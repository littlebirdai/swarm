import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { convexToJson } from "convex/values";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { recomputeWorkspaceForConversation } from "./lib/access";
import { projectAction } from "./syncLog";
import {
  asUser,
  requireFixture,
  serverTest,
} from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";

const PREVIOUS_FLAG = process.env.SWARM_INTEREST_SCOPES;

beforeEach(() => {
  process.env.SWARM_INTEREST_SCOPES = "1";
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
  if (PREVIOUS_FLAG === undefined) delete process.env.SWARM_INTEREST_SCOPES;
  else process.env.SWARM_INTEREST_SCOPES = PREVIOUS_FLAG;
});

type Fixture = Awaited<ReturnType<typeof seed>>;
type HomeTable = "tasks" | "docs";
type Viewer = { userId: string; heldKeys: ReadonlySet<string> };

async function seed() {
  const t = serverTest();
  const ids = await t.run(async (ctx) => {
    const rows = fixtureRows(ctx.db, "interest-scope-sync-trace");
    const owner = await rows.user({ name: "Owner" });
    const teammate = await rows.user({ name: "Teammate" });
    const outsider = await rows.user({ name: "Outsider" });
    const team = await rows.team({ name: "Team", features: { chat: true } });
    await rows.membership(owner, team, { role: "admin" });
    await rows.membership(teammate, team);
    const workspace = `team:${team}`;
    const project = (title: string) =>
      ctx.db.insert("projects", {
        user_id: owner,
        team_id: team,
        workspace,
        title,
        status: "active",
        created_at: 1,
        updated_at: 1,
      });
    const other = await project("Other");
    const main = await project("Main");
    const home = (pid: Id<"projects">) => ({
      team_id: team,
      workspace,
      project_id: pid,
      home_scope: `project:${pid}`,
    });
    const early = await rows.task(owner, home(other));
    const tasks = [];
    for (let i = 0; i < 6; i++) tasks.push(await rows.task(owner, home(main)));
    const docs = [];
    for (let i = 0; i < 130; i++) docs.push(await rows.doc(owner, home(main)));
    const plans = [];
    for (let i = 0; i < 5; i++) plans.push(await rows.plan(owner, home(main)));
    const conversation = await rows.conversation(owner);
    const personalTask = await rows.task(owner, {
      workspace: `user:${owner}`,
      home_scope: `user:${owner}`,
    });
    const teammateTask = await rows.task(teammate, home(main));
    const dirDoc = await rows.doc(owner, {
      team_id: team,
      workspace,
      home_scope: `dir:${team}`,
    });
    const channel = await ctx.db.insert("chat_channels", {
      team_id: team,
      name: "general",
      kind: "public",
      workspace,
      created_by: owner,
      created_at: 1,
      updated_at: 1,
    });
    const token = "trace-token";
    await rows.token(owner, token);
    return {
      owner,
      teammate,
      outsider,
      team,
      main,
      other,
      early,
      tasks,
      docs,
      plans,
      conversation,
      personalTask,
      teammateTask,
      dirDoc,
      channel,
      token,
    };
  });
  return {
    t,
    ...ids,
    as: asUser(t, ids.owner),
    asTeammate: asUser(t, ids.teammate),
  };
}

const scopeOf = (f: Fixture) => `project:${f.main}`;

async function shortId(f: Fixture, id: Id<"tasks">) {
  return f.t.run(async (ctx) => (await ctx.db.get(id))!.short_id);
}

async function head(f: Fixture, scope: string) {
  const reply = await f.as.query(api.syncLog.getHeads, { scopes: [scope] });
  return reply.heads.find((h) => h.scope_key === scope)?.position ?? 0;
}

async function pendingSlots(f: Fixture, scope?: string) {
  return f.t.run((ctx) =>
    scope
      ? ctx.db
          .query("sync_outbox")
          .withIndex("by_scope_pending", (q) =>
            q.eq("scope_key", scope).eq("pending", true),
          )
          .collect()
      : ctx.db
          .query("sync_outbox")
          .withIndex("by_pending", (q) => q.eq("pending", true))
          .collect(),
  );
}

async function drainAll(f: Fixture, scope?: string) {
  for (const slot of await pendingSlots(f, scope))
    await f.t.mutation(internal.syncOutbox.drain, { id: slot._id });
}

type KeysetCursor = { creationTime: number; skipIds: string[] } | null;

async function keysetPage(
  f: Fixture,
  table: HomeTable,
  homeScope: string,
  cursor: KeysetCursor,
  maxRows: number,
  maxBytes: number,
) {
  return f.t.run(async (ctx) => {
    const from = cursor?.creationTime ?? 0;
    const skip = new Set(cursor?.skipIds ?? []);
    const ids: string[] = [];
    let bytes = 0;
    let largest = 0;
    let last: { creationTime: number; skipIds: string[] } | null = null;
    let done = true;
    const query = ctx.db
      .query(table)
      .withIndex("by_creation_time", (q) => q.gte("_creationTime", from))
      .filter((q) => q.eq(q.field("home_scope"), homeScope));
    for await (const row of query) {
      const id = String(row._id);
      if (row._creationTime === from && skip.has(id)) continue;
      const size = JSON.stringify(row).length;
      if (
        ids.length >= maxRows ||
        (ids.length > 0 && bytes + size > maxBytes)
      ) {
        done = false;
        break;
      }
      ids.push(id);
      bytes += size;
      largest = Math.max(largest, bytes);
      last =
        last && last.creationTime === row._creationTime
          ? { creationTime: row._creationTime, skipIds: [...last.skipIds, id] }
          : { creationTime: row._creationTime, skipIds: [id] };
      if (last.creationTime === from)
        last.skipIds = [...new Set([...skip, ...last.skipIds])];
    }
    return { ids, cursor: done ? null : last, done, bytes: largest };
  });
}

async function readScope(
  f: Fixture,
  table: HomeTable,
  homeScope: string,
  maxRows: number,
  maxBytes: number,
  between?: (page: number) => Promise<void>,
) {
  const seen: string[] = [];
  const pageBytes: number[] = [];
  let cursor: KeysetCursor = null;
  let pages = 0;
  for (let done = false; !done; pages++) {
    const next = await keysetPage(
      f,
      table,
      homeScope,
      cursor,
      maxRows,
      maxBytes,
    );
    seen.push(...next.ids);
    pageBytes.push(next.bytes);
    cursor = next.cursor;
    done = next.done;
    if (between) await between(pages);
  }
  return { seen, pages, pageBytes };
}

type Op = "upsert" | "delete";

async function settle(
  f: Fixture,
  scope: string,
  anchor: number,
  viewer: Viewer,
  pageSize = 2,
) {
  const ops = new Map<string, Op>();
  const rangeOnly = new Map<string, Op>();
  const cargo = new Map<string, boolean>();
  let from = anchor;
  let pages = 0;
  for (;;) {
    pages++;
    const page = await f.t.run(async (ctx) => {
      const rows = await ctx.db
        .query("sync_actions")
        .withIndex("by_scope_position", (q) =>
          q.eq("scope_key", scope).gt("position", from),
        )
        .take(pageSize + 1);
      const actions = rows
        .slice(0, pageSize)
        .filter((row) => row.op === "upsert" || row.op === "delete")
        .map((row) => {
          const projected = projectAction(row, viewer, true);
          return [
            projected.entity_id,
            projected.op,
            row.position,
            projected.patch !== undefined,
          ] as const;
        });
      const last = rows.length <= pageSize;
      const slots = last
        ? await ctx.db
            .query("sync_outbox")
            .withIndex("by_scope_pending", (q) =>
              q.eq("scope_key", scope).eq("pending", true),
            )
            .collect()
        : [];
      const pending = slots
        .filter((slot) => slot.op === "upsert" || slot.op === "delete")
        .map((slot) => {
          const projected = projectAction(
            {
              entity_type: slot.entity_type,
              entity_id: slot.entity_id,
              position: 0,
              op: slot.op,
              access_owner: slot.access?.access_owner,
              access_key: slot.access?.access_key,
              access_grants: slot.access?.access_grants,
            },
            viewer,
            false,
          );
          return [projected.entity_id, projected.op] as const;
        });
      return { actions, pending, last };
    });
    for (const [id, op, position, hasCargo] of page.actions) {
      cargo.set(id, hasCargo);
      ops.set(id, op as Op);
      rangeOnly.set(id, op as Op);
      from = position;
    }
    if (page.last) {
      for (const [id, op] of page.pending) ops.set(id, op as Op);
      return { ops, rangeOnly, pages, cargo };
    }
  }
}

function compose(seen: Iterable<string>, ops: Map<string, string>) {
  const result = new Set(seen);
  for (const [id, op] of ops) {
    if (op === "upsert") result.add(id);
    else result.delete(id);
  }
  return result;
}

async function truth(f: Fixture, table: HomeTable, homeScope: string) {
  const ids = await f.t.run(async (ctx) => {
    const rows = await ctx.db
      .query(table)
      .filter((q) => q.eq(q.field("home_scope"), homeScope))
      .collect();
    return rows.map((row) => String(row._id));
  });
  return new Set(ids);
}

async function logUpserts(f: Fixture, scope: string) {
  const ids = await f.t.run(async (ctx) => {
    const rows = await ctx.db
      .query("sync_actions")
      .withIndex("by_scope_position", (q) => q.eq("scope_key", scope))
      .collect();
    return rows
      .filter((row) => row.op === "upsert")
      .map((row) => row.entity_id);
  });
  return new Set(ids);
}

const sorted = (s: Iterable<string>) => [...s].sort();
const ownerViewer = (f: Fixture): Viewer => ({
  userId: String(f.owner),
  heldKeys: new Set([`user:${f.owner}`, `team:${f.team}`]),
});
const outsiderViewer = (f: Fixture): Viewer => ({
  userId: String(f.outsider),
  heldKeys: new Set([`user:${f.outsider}`]),
});

describe("interest-scope sync observed traces", () => {
  test("a save opens an outbox slot at position 0; the head moves only when the drain runs", async () => {
    const f = await seed();
    const scope = scopeOf(f);
    const before = await head(f, scope);
    await f.as.mutation(api.taskWebUpdate.webUpdate, {
      short_id: await shortId(f, f.tasks[0]),
      title: "Renamed",
    });
    const slots = await pendingSlots(f, scope);
    expect(slots.map((s) => [s.entity_id, s.op, s.position])).toEqual([
      [String(f.tasks[0]), "upsert", 0],
    ]);
    expect(await head(f, scope)).toBe(before);
    await drainAll(f, scope);
    expect(await head(f, scope)).toBe(before + 1);
    expect(await pendingSlots(f, scope)).toEqual([]);
  });

  test("a task moved between keyset pages is missed or kept by the pages; the paged settle with pending slots is exact before the drain", async () => {
    const f = await seed();
    const scope = scopeOf(f);
    const anchor = await head(f, scope);
    const { seen } = await readScope(f, "tasks", scope, 3, 1 << 20, (page) =>
      page === 0
        ? (async () => {
            await f.as.mutation(api.taskWebUpdate.webUpdate, {
              short_id: await shortId(f, f.tasks[0]),
              project_id: String(f.other),
            });
            await f.as.mutation(api.taskWebUpdate.webUpdate, {
              short_id: await shortId(f, f.early),
              project_id: String(f.main),
            });
          })()
        : Promise.resolve(),
    );
    const expected = await truth(f, "tasks", scope);
    expect(seen).toContain(String(f.tasks[0]));
    expect(seen).not.toContain(String(f.early));
    expect(sorted(seen)).not.toEqual(sorted(expected));

    const beforeDrain = await settle(f, scope, anchor, ownerViewer(f));
    expect(await head(f, scope)).toBe(anchor);
    expect(sorted(compose(seen, beforeDrain.rangeOnly))).not.toEqual(
      sorted(expected),
    );
    expect(sorted(compose(seen, beforeDrain.ops))).toEqual(sorted(expected));

    await drainAll(f);
    const afterDrain = await settle(f, scope, anchor, ownerViewer(f), 1);
    expect(afterDrain.pages).toBeGreaterThan(1);
    expect(sorted(compose(seen, afterDrain.rangeOnly))).toEqual(
      sorted(expected),
    );
  });

  test("a doc deleted after its page stays in the pages; the settle read removes it", async () => {
    const f = await seed();
    const scope = scopeOf(f);
    const anchor = await head(f, scope);
    const { seen, pages } = await readScope(
      f,
      "docs",
      scope,
      12,
      1 << 20,
      async (page) => {
        if (page === 0)
          await f.as.mutation(api.docs.remove, {
            api_token: f.token,
            id: f.docs[0],
          });
      },
    );
    expect(pages).toBe(11);
    expect(seen).toHaveLength(130);
    expect(seen).toContain(String(f.docs[0]));

    const expected = await truth(f, "docs", scope);
    expect(expected.size).toBe(129);
    const read = await settle(f, scope, anchor, ownerViewer(f));
    expect(read.rangeOnly.size).toBe(0);
    expect(sorted(compose(seen, read.ops))).toEqual(sorted(expected));
  });

  test("keyset pages that close at a byte cap resume without skipping or repeating a row", async () => {
    const f = await seed();
    const scope = scopeOf(f);
    const { seen, pages, pageBytes } = await readScope(
      f,
      "docs",
      scope,
      12,
      2000,
    );
    expect(pages).toBeGreaterThan(11);
    expect(pageBytes.every((bytes) => bytes <= 2000)).toBe(true);
    expect(new Set(seen).size).toBe(seen.length);
    expect(sorted(seen)).toEqual(sorted(await truth(f, "docs", scope)));
  });

  test("the settle read projects actions and pending slots for the caller", async () => {
    const f = await seed();
    const scope = scopeOf(f);
    const anchor = await head(f, scope);
    await f.as.mutation(api.taskWebUpdate.webUpdate, {
      short_id: await shortId(f, f.tasks[1]),
      title: "Renamed",
    });
    await f.as.mutation(api.taskWebUpdate.webUpdate, {
      short_id: await shortId(f, f.tasks[2]),
      title: "Renamed",
    });
    await drainAll(f, scope);
    await f.as.mutation(api.taskWebUpdate.webUpdate, {
      short_id: await shortId(f, f.tasks[3]),
      title: "Renamed",
    });
    const owner = await settle(f, scope, anchor, ownerViewer(f), 1);
    const outsider = await settle(f, scope, anchor, outsiderViewer(f), 1);
    const changed = [f.tasks[1], f.tasks[2], f.tasks[3]].map(String);
    expect(sorted(owner.ops.keys())).toEqual(sorted(changed));
    expect([...owner.ops.values()].every((op) => op === "upsert")).toBe(true);
    expect(sorted(outsider.ops.keys())).toEqual(sorted(changed));
    expect([...outsider.ops.values()].every((op) => op === "delete")).toBe(
      true,
    );
    const drained = [f.tasks[1], f.tasks[2]].map(String);
    expect(drained.every((id) => owner.cargo.get(id) === true)).toBe(true);
    expect(drained.every((id) => outsider.cargo.get(id) === false)).toBe(true);
  });

  test("the user scope log holds owned rows in every workspace and tasks assigned by others", async () => {
    const f = await seed();
    const userScope = `user:${f.owner}`;
    await f.as.mutation(api.taskWebUpdate.webUpdate, {
      short_id: await shortId(f, f.tasks[0]),
      title: "Team task",
    });
    await f.as.mutation(api.taskWebUpdate.webUpdate, {
      short_id: await shortId(f, f.personalTask),
      title: "Personal task",
    });
    await f.as.mutation(api.docs.webUpdate, {
      id: f.dirDoc,
      title: "Team doc",
    });
    await f.asTeammate.mutation(api.taskWebUpdate.webUpdate, {
      short_id: await shortId(f, f.teammateTask),
      assignee: String(f.owner),
    });
    await drainAll(f);

    const written = [f.tasks[0], f.personalTask, f.dirDoc, f.teammateTask].map(
      String,
    );
    expect(sorted(await logUpserts(f, userScope))).toEqual(sorted(written));

    const snapshot = await f.t.run(async (ctx) => {
      const owned = [
        ...(await ctx.db
          .query("tasks")
          .withIndex("by_user_id", (q) => q.eq("user_id", f.owner))
          .collect()),
        ...(await ctx.db
          .query("docs")
          .withIndex("by_user_id", (q) => q.eq("user_id", f.owner))
          .collect()),
      ].map((row) => String(row._id));
      const assigned = (
        await ctx.db
          .query("tasks")
          .withIndex("by_assignee_status", (q) =>
            q.eq("assignee", String(f.owner)),
          )
          .collect()
      ).map((row) => String(row._id));
      return { owned, assigned };
    });
    expect(snapshot.owned).not.toContain(String(f.teammateTask));
    expect(snapshot.assigned).toEqual([String(f.teammateTask)]);
    const covered = new Set([...snapshot.owned, ...snapshot.assigned]);
    expect(written.every((id) => covered.has(id))).toBe(true);
  });

  test("a team row without a project fans to its dir scope, and projects carry no home scope", async () => {
    const f = await seed();
    const dirScope = `dir:${f.team}`;
    await f.as.mutation(api.docs.webUpdate, {
      id: f.dirDoc,
      title: "Team doc",
    });
    await drainAll(f);
    expect(sorted(await logUpserts(f, dirScope))).toEqual([String(f.dirDoc)]);
    const { seen } = await readScope(f, "docs", dirScope, 12, 1 << 20);
    expect(seen).toEqual([String(f.dirDoc)]);
    const projects = await f.t.run((ctx) => ctx.db.query("projects").collect());
    expect(projects.every((p) => !("home_scope" in p))).toBe(true);
  });

  test("chat messages never reach the change log, so channel scopes have no positions", async () => {
    const f = await seed();
    for (let i = 0; i < 9; i++)
      await f.as.mutation(api.chat.sendMessage, {
        channel_id: f.channel,
        content: `message ${i + 1}`,
      });
    const scope = `channel:${f.channel}`;
    const { messages, actions, slots } = await f.t.run(async (ctx) => ({
      messages: await ctx.db
        .query("chat_messages")
        .withIndex("by_channel_created", (q) => q.eq("channel_id", f.channel))
        .collect(),
      actions: await ctx.db
        .query("sync_actions")
        .withIndex("by_scope_position", (q) => q.eq("scope_key", scope))
        .collect(),
      slots: await ctx.db
        .query("sync_outbox")
        .withIndex("by_scope_entity", (q) => q.eq("scope_key", scope))
        .collect(),
    }));
    expect(messages).toHaveLength(9);
    expect(messages.every((m) => m.home_scope === scope)).toBe(true);
    expect(actions).toEqual([]);
    expect(slots).toEqual([]);
    expect(await head(f, scope)).toBe(0);
  });

  test("the heads reply grows with the digits of its positions", async () => {
    const f = await seed();
    const scope = `user:${f.owner}`;
    const bytes = async (position: number, floor: number) => {
      await f.t.run(async (ctx) => {
        const row = await ctx.db
          .query("sync_heads")
          .withIndex("by_scope", (q) => q.eq("scope_key", scope))
          .unique();
        if (row) await ctx.db.patch(row._id, { position, floor });
        else
          await ctx.db.insert("sync_heads", {
            scope_key: scope,
            position,
            floor,
            updated_at: 1,
          });
      });
      const reply = await f.as.query(api.syncLog.getHeads, { scopes: [scope] });
      return JSON.stringify(convexToJson(reply)).length;
    };
    const small = await bytes(1, 0);
    expect(small).toBe(88);
    expect(await bytes(1234, 0)).toBe(small + 3);
    expect(await bytes(1234567, 1200000)).toBe(small + 12);
  });

  test("every byIds query answers an empty list when there is no user", async () => {
    const f = await seed();
    const signedOut = await f.t.query(api.taskWebList.webGetByIds, {
      ids: [String(f.tasks[0])],
    });
    expect(signedOut).toEqual({ items: [] });
    expect(
      await f.t.query(api.docs.webGetByIds, { ids: [String(f.docs[0])] }),
    ).toEqual({ docs: [] });
    expect(
      await f.t.query(api.plans.webGetByIds, { ids: [String(f.plans[0])] }),
    ).toEqual([]);
    expect(
      await f.t.query(api.projects.webGetByIds, { ids: [String(f.main)] }),
    ).toEqual([]);
    expect(
      await f.t.query(api.inboxShelves.getInboxSessionsByIds, {
        ids: [String(f.conversation)],
      }),
    ).toEqual({ sessions: [] });
    const signedIn = await f.as.query(api.taskWebList.webGetByIds, {
      ids: [String(f.tasks[0])],
    });
    expect(signedIn.items).toHaveLength(1);
  });

  test("two server paths write the task's comment stamps and home_scope themselves", async () => {
    const f = await seed();
    const scope = scopeOf(f);
    const stamps = (id: Id<"tasks">) =>
      f.t.run(async (ctx) => {
        const task = (await ctx.db.get(id))!;
        return {
          last_comment_at: task.last_comment_at,
          updated_at: task.updated_at,
          home_scope: task.home_scope,
        };
      });
    const before = await stamps(f.tasks[0]);
    const { comment_id, conversation_id } = await f.t.run(async (ctx) => ({
      comment_id: await ctx.db.insert("task_comments", {
        task_id: f.tasks[0],
        author: "line",
        comment_type: "note",
        text: "the agent chose to stay quiet",
        created_at: 1,
      }),
      conversation_id: await ctx.db.insert("conversations", {
        user_id: f.owner,
        session_id: "repair-session",
        agent_type: "claude_code",
        started_at: 1,
        updated_at: 1,
        message_count: 0,
        is_private: true,
        status: "active",
      }),
    }));
    await f.t.mutation(internal.taskCommentRepair.restoreSessionAuthor, {
      comment_id,
      conversation_id,
      expected_text: "the agent chose to stay quiet",
      dry_run: false,
    });
    const after = await stamps(f.tasks[0]);
    const lastCommentAt = requireFixture(
      after.last_comment_at,
      "a comment timestamp",
    );
    expect(lastCommentAt).not.toBe(before.last_comment_at);
    expect(after.updated_at).toBe(lastCommentAt);
    expect(
      (await pendingSlots(f, scope)).map((s) => [s.entity_id, s.op]),
    ).toEqual([[String(f.tasks[0]), "upsert"]]);

    const linked = await f.t.run(async (ctx) => {
      const conversation = await ctx.db.insert("conversations", {
        user_id: f.owner,
        team_id: f.team,
        session_id: "linked-session",
        agent_type: "claude_code",
        started_at: 1,
        updated_at: 1,
        message_count: 0,
        is_private: false,
        team_visibility: "full",
        auto_shared: true,
        status: "active",
      });
      await ctx.db.patch(f.tasks[1], {
        created_from_conversation: conversation,
        first_linked_conversation: conversation,
        workspace: `user:${f.owner}`,
        home_scope: `user:${f.owner}`,
      });
      const moved = await recomputeWorkspaceForConversation(
        ctx as any,
        (await ctx.db.get(conversation))!,
      );
      const task = (await ctx.db.get(f.tasks[1]))!;
      return { moved, task };
    });
    expect(linked.moved).toBe(1);
    expect(linked.task.workspace).toBe(`team:${f.team}`);
    expect(linked.task.home_scope).toBe(`project:${f.main}`);
  });
});
