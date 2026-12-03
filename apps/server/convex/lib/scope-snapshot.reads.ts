import { wireBytes } from "./convex-wire.bytes";
import { headFor } from "./sync-head.state";
import type { QueryCtx } from "../_generated/server";
import { enrichScopeDocs } from "../docs";
import { enrichScopeSessions } from "../inboxShelves";
import { admitsChatMessage } from "./channel-sync.rules";
import { chatExtraFor } from "./chat-rows.reads";
import { enrichTasks } from "./taskEnrich";
import { scopePlanEnricher } from "./plan-liveness.reads";
import {
  authorizeScopeRead,
  restartScopeRead,
  SNAPSHOT_PROTOCOL,
  type ScopeRequest,
  isPosition,
} from "./scope-protocol.rules";
import {
  SNAPSHOT_MAX_BYTES,
  snapshotScanBudget,
  SnapshotScanLimit,
} from "./scope-snapshot.budget";
import { scopeAllowsWorkRow } from "../data";

const DAY = 24 * 60 * 60 * 1000;
const CHANNEL_WINDOW = 500;
const WORK = ["projects", "tasks", "docs", "plans"] as const;
const TABLES = {
  dir: WORK,
  project: ["tasks", "docs", "plans"],
  user: [...WORK, "assigned_tasks", "conversations", "session_owners"],
  channel: ["chat_timeline"],
} as const;
type Kind = keyof typeof TABLES;
type Table = (typeof TABLES)[Kind][number];
type Cursor = {
  t: number;
  c: number | null;
  s: string[];
  n: number;
  w: number | null;
};
type Extra = Awaited<ReturnType<typeof chatExtraFor>>;
type Page = { table: Table; rows: any[]; extra?: Extra };
type Shaped = { row: any; extra?: Extra };
type Scanned = {
  raw: any;
  key: number;
  admitted: any;
  startedEmpty: boolean;
  failed: boolean;
};
const SHAPE_CHUNK = 16;

function chatExtraOf(extra: Extra, row: any): Extra {
  return {
    reactions: extra.reactions.filter(
      (reaction) => String(reaction.message_id) === String(row._id),
    ),
    authors: extra.authors.filter(
      (author) => String(author._id) === String(row.user_id),
    ),
    threads: extra.threads.filter(
      (thread) => String(thread.root_id) === String(row._id),
    ),
  };
}

function validCursor(value: unknown, kind: Kind): value is Cursor {
  if (!value || typeof value !== "object") return false;
  const { t, c, s, n, w } = value as Cursor;
  if (!isPosition(t) || t >= TABLES[kind].length) return false;
  if (c !== null && !Number.isFinite(c)) return false;
  if (
    !Array.isArray(s) ||
    !s.every((id) => typeof id === "string" && id.length <= 64) ||
    new Set(s).size !== s.length ||
    (c === null) !== (s.length === 0)
  )
    return false;
  if (!isPosition(n) || n >= CHANNEL_WINDOW || (kind !== "channel" && n !== 0))
    return false;
  return kind === "user" ? Number.isFinite(w) : w === null;
}

function source(
  db: any,
  table: Table,
  kind: Kind,
  scope: string,
  id: string,
  cursor: Cursor,
) {
  const timeline = table === "chat_timeline";
  const key = timeline ? "created_at" : "_creationTime";
  const tableName = timeline
    ? "chat_messages"
    : table === "assigned_tasks"
      ? "tasks"
      : table;
  const index = timeline
    ? "by_channel_timeline"
    : table === "assigned_tasks"
      ? "by_assignee"
      : kind === "user"
        ? "by_user_id"
        : "by_home_scope";

  return db
    .query(tableName)
    .withIndex(index, (q: any) => {
      const range = timeline
        ? q.eq("channel_id", id).eq("timeline", true)
        : table === "assigned_tasks"
          ? q.eq("assignee", id)
          : kind === "user"
            ? q.eq("user_id", id)
            : q.eq("home_scope", scope);
      if (cursor.c === null) return range;
      return timeline ? range.lte(key, cursor.c) : range.gte(key, cursor.c);
    })
    .order(timeline ? "desc" : "asc") as AsyncIterable<any>;
}

function withRow(page: Page, row: any, extra?: Extra): Page {
  if (!extra) return { ...page, rows: [...page.rows, row] };
  const authors = new Map(
    [...(page.extra?.authors ?? []), ...extra.authors].map((author) => [
      author._id,
      author,
    ]),
  );
  return {
    ...page,
    rows: [...page.rows, row],
    extra: {
      authors: [...authors.values()],
      reactions: [...(page.extra?.reactions ?? []), ...extra.reactions],
      threads: [...(page.extra?.threads ?? []), ...extra.threads],
    },
  };
}

export async function readScopeSnapshot(
  ctx: QueryCtx,
  args: ScopeRequest & { after: unknown },
) {
  const access = await authorizeScopeRead(ctx, args);
  if ("status" in access) return access;
  const [scopeKind, id] = args.scope_key.split(":");
  if (!Object.prototype.hasOwnProperty.call(TABLES, scopeKind))
    return restartScopeRead(args.attempt);
  const kind = scopeKind as Kind;
  if (args.after !== null && !validCursor(args.after, kind))
    return restartScopeRead(args.attempt);

  const anchor =
    args.after === null
      ? ((await headFor(ctx.db, args.scope_key))?.position ?? 0)
      : undefined;
  let cursor: Cursor = args.after ?? {
    t: 0,
    c: null,
    s: [],
    n: 0,
    w: kind === "user" ? Date.now() - 30 * DAY : null,
  };
  let windowFloor = cursor.w;
  const pages: Page[] = [];
  const budget = snapshotScanBudget(ctx);
  const plans = scopePlanEnricher(budget.ctx, access.userId);
  const ok = {
    status: "ok",
    v: SNAPSHOT_PROTOCOL,
    attempt: args.attempt,
    ...(anchor !== undefined ? { snapshotPosition: anchor } : {}),
  } as const;
  const reply = (
    next: Cursor | null,
    selected = pages,
    floor = windowFloor,
  ) => ({
    ...ok,
    pages: selected,
    windowFloor: floor,
    next,
    done: next === null,
  });

  const admit = async (table: Table, row: any) => {
    const measured = budget.ctx;
    if (table === "chat_timeline") return admitsChatMessage(row) ? row : null;
    if (table === "session_owners")
      row = await measured.db.get("conversations", row.conversation_id);
    if (table === "conversations" || table === "session_owners") {
      if (!row || (row.status !== "active" && row.status !== "completed"))
        return null;
      const stamp = Math.max(
        row.updated_at,
        row._creationTime,
        row.inbox_stashed_at ?? 0,
        row.inbox_dismissed_at ?? 0,
      );
      return stamp >= cursor.w! ? row : null;
    }
    return (await scopeAllowsWorkRow(
      measured,
      table === "assigned_tasks" ? "tasks" : table,
      row,
      access.userId,
      access.heldKeys,
    ))
      ? row
      : null;
  };

  const shapeAll = async (
    table: Table,
    rows: any[],
  ): Promise<Map<string, Shaped>> => {
    const measured = budget.ctx;
    const byId = (shaped: any[]) =>
      new Map<string, Shaped>(shaped.map((row) => [String(row._id), { row }]));
    if (table === "chat_timeline") {
      const extra = await chatExtraFor(measured, rows);
      return new Map(
        rows.map((row) => [
          String(row._id),
          { row, extra: chatExtraOf(extra, row) },
        ]),
      );
    }
    switch (table) {
      case "conversations":
      case "session_owners":
        return byId(await enrichScopeSessions(measured, access.userId, rows));
      case "tasks":
      case "assigned_tasks":
        return byId(
          await enrichTasks(
            measured,
            access.userId,
            rows.map((row) => ({ ...row })),
            { includeComments: false, heldKeys: access.heldKeys },
          ),
        );
      case "docs":
        return byId(
          await enrichScopeDocs(
            measured,
            access.userId,
            rows.map((row) => ({ ...row })),
            access.heldKeys,
          ),
        );
      case "plans":
        return byId(await plans(rows));
      case "projects":
        return byId(rows);
    }
  };

  while (cursor.t < TABLES[kind].length) {
    const table = TABLES[kind][cursor.t];
    const limit = table === "docs" ? 12 : table === "plans" ? 25 : 100;
    let page: Page = { table, rows: [] };
    const finish = (next: Cursor | null) =>
      reply(next, page.rows.length ? [...pages, page] : pages);
    let chunk: Scanned[] = [];
    let admittedInChunk = 0;
    const flush = async () => {
      const entries = chunk;
      chunk = [];
      admittedInChunk = 0;
      const admittedRows = entries.flatMap((entry) =>
        entry.admitted && !entry.failed ? [entry.admitted] : [],
      );
      const hitsBeforeShape = budget.hits();
      const shapeHitLimit = () => budget.hits() > hitsBeforeShape;
      let shapedById: Map<string, Shaped> | null;
      try {
        shapedById = admittedRows.length
          ? await shapeAll(table, admittedRows)
          : new Map();
        if (shapeHitLimit()) throw new SnapshotScanLimit();
      } catch (error) {
        if (!(error instanceof SnapshotScanLimit)) throw error;
        shapedById = null;
      }
      for (const entry of entries) {
        const { raw, key, admitted } = entry;
        let shaped: Shaped | null;
        if (admitted && !entry.failed && shapedById)
          shaped = shapedById.get(String(admitted._id)) ?? null;
        else if (entry.failed || admitted) {
          if (!entry.startedEmpty || !admitted) return finish(cursor);
          shaped = { row: { _id: admitted._id, partial: true } };
        } else shaped = null;
        const n = cursor.n + Number(table === "chat_timeline" && !!shaped);
        const next: Cursor = {
          ...cursor,
          c: key,
          s: key === cursor.c ? [...cursor.s, raw._id] : [raw._id],
          n,
        };
        if (shaped) {
          const finalTimelineRow = n === CHANNEL_WINDOW;
          const floor = finalTimelineRow ? key : windowFloor;
          const continuation = finalTimelineRow ? null : next;
          let prospective = withRow(page, shaped.row, shaped.extra);
          if (
            wireBytes(reply(continuation, [...pages, prospective], floor)) >
            SNAPSHOT_MAX_BYTES
          ) {
            const single = withRow(
              { table, rows: [] },
              shaped.row,
              shaped.extra,
            );
            if (
              wireBytes(reply(continuation, [single], floor)) <=
                SNAPSHOT_MAX_BYTES ||
              page.rows.length ||
              pages.length
            )
              return finish(cursor);
            prospective = withRow(page, { _id: shaped.row._id, partial: true });
          }
          page = prospective;
          windowFloor = floor;
          if (finalTimelineRow) return finish(null);
        }
        cursor = next;
        if (entry.failed || shapeHitLimit()) return finish(cursor);
      }
      return null;
    };
    for await (const raw of source(
      ctx.db,
      table,
      kind,
      args.scope_key,
      id,
      cursor,
    )) {
      const key =
        table === "chat_timeline" ? raw.created_at : raw._creationTime;
      if (key === cursor.c && cursor.s.includes(raw._id)) continue;
      if (
        page.rows.length + admittedInChunk >= limit ||
        (table === "chat_timeline" &&
          cursor.n + admittedInChunk >= CHANNEL_WINDOW)
      ) {
        const done = await flush();
        if (done) return done;
      }
      if (page.rows.length >= limit) return finish(cursor);
      const startedEmpty = budget.empty();
      let admitted;
      let failed = false;
      try {
        budget.charge(raw);
        admitted = await admit(table, raw);
        if (budget.exhausted()) throw new SnapshotScanLimit();
      } catch (error) {
        if (!(error instanceof SnapshotScanLimit)) throw error;
        failed = true;
      }
      chunk.push({ raw, key, admitted, startedEmpty, failed });
      if (admitted) admittedInChunk++;
      if (failed || startedEmpty || admittedInChunk >= SHAPE_CHUNK) {
        const done = await flush();
        if (done) return done;
      }
    }
    const done = await flush();
    if (done) return done;
    if (page.rows.length) pages.push(page);
    cursor = { t: cursor.t + 1, c: null, s: [], n: 0, w: cursor.w };
  }
  return reply(null);
}
