import { reactionsForMessages } from "@codecast/client-store/chat-selectors";
import { api } from "@codecast/convex/convex/_generated/api";
import { planCargoApply } from "@codecast/client-models/sync-log-cargo";
import type { createScopeLogFreshness } from "@codecast/client-store/scope-log-freshness";
import {
  missingScopeRows,
  scopeRowsByCollection,
  rowScopes,
  scopeLogIdentity,
  scopeRowKey,
  type HeldScopeRows,
  type ScopeCollection,
  type ScopeRow,
  type ScopeRowChange,
  type ScopeSeen,
  type ScopeSeenAction,
} from "@codecast/client-store/scope-replay-rows";
import {
  batchGet,
  chunkIds,
  queryReplay,
  UnauthenticatedByIds,
} from "./sync-feed-rows";

export class ScopeUnauthenticated extends Error {}
export class ScopeConflicted extends Error {}

type ScopeFreshness = ReturnType<typeof createScopeLogFreshness>;

type CompositionInput = {
  scope: string;
  attempt: string;
  viewer: string;
  subscribed: ReadonlySet<string>;
  held: HeldScopeRows;
  seen?: ScopeSeen;
  windowFloor: number | null;
  actions: ScopeSeenAction[];
  freshness: ScopeFreshness;
};

type Composition = {
  direct: Map<string, ScopeRowChange>;
  read: Map<string, ScopeRowChange>;
  parentOnlyIds: Set<string>;
};

export function composeScopeRows(input: CompositionInput): Composition {
  const { freshness, attempt, held, seen, actions } = input;
  const direct = new Map<string, ScopeRowChange>();
  const read = new Map<string, ScopeRowChange>();
  for (const [key, value] of seen ?? []) {
    const target =
      value.change.row?.partial ||
      freshness.newer(key, value.requestStartSeq, attempt)
        ? read
        : direct;
    target.set(key, value.change);
  }
  if (seen) {
    for (const change of missingScopeRows(
      input.scope,
      held,
      input.viewer,
      seen,
      input.windowFloor,
    )) {
      const shared = rowScopes(change, held, input.viewer).some(
        (scope) => scope !== input.scope && input.subscribed.has(scope),
      );
      (shared ? read : direct).set(scopeRowKey(change), {
        ...change,
        row: null,
      });
    }
  }
  const parentOnlyIds = new Set<string>();
  const explicitMessages = new Set<string>();
  for (const { action, requestStartSeq } of actions) {
    if (action.parent_id && action.entity_type === "chat_messages")
      parentOnlyIds.add(action.parent_id);
    const change = scopeLogIdentity(action);
    if (!change) continue;
    if (change.collection === "chatMessages") explicitMessages.add(change.id);
    const key = scopeRowKey(change);
    const base = direct.get(key)?.row ?? held[change.collection]?.[change.id];
    const hasTwin =
      change.collection === "sessions" &&
      (held.conversations?.[change.id] || held.messages?.[change.id]);
    if (action.op === "delete" && !base && !hasTwin && !read.has(key)) {
      direct.set(key, change);
      read.delete(key);
      continue;
    }
    direct.delete(key);
    if (
      action.op !== "upsert" ||
      !action.patch ||
      action.partial ||
      freshness.newer(key, requestStartSeq, attempt) ||
      read.has(key)
    ) {
      read.set(key, change);
      continue;
    }
    const coll = change.collection;
    if (
      coll === "chatMessages" ||
      coll === "chatReactions" ||
      coll === "chatThreadSummaries" ||
      coll === "chatAuthors" ||
      (coll === "sessions" && !base)
    ) {
      read.set(key, change);
      continue;
    }
    const plan = planCargoApply(coll, { ...action, patch: action.patch }, base);
    if (plan.refetch || !base) {
      read.set(key, change);
      continue;
    }
    const row: ScopeRow = { ...base, ...plan.fields, _id: change.id };
    for (const field of plan.unset) delete row[field];
    direct.set(key, { ...change, row });
  }
  for (const id of parentOnlyIds) {
    const parent: ScopeRowChange = {
      collection: "chatMessages",
      id,
      row: null,
    };
    const key = scopeRowKey(parent);
    if (direct.has(key) || read.has(key) || explicitMessages.has(id)) {
      parentOnlyIds.delete(id);
    } else {
      read.set(key, parent);
    }
  }
  return { direct, read, parentOnlyIds };
}

const chatSidecars = {
  reactions: "chatReactions",
  authors: "chatAuthors",
  threads: "chatThreadSummaries",
} as const;

async function readRows(
  convex: unknown,
  changes: ScopeRowChange[],
  signal: AbortSignal,
  held: HeldScopeRows,
): Promise<ScopeRowChange[]> {
  const byCollection = scopeRowsByCollection(changes);
  const found: ScopeRowChange[] = [];
  for (const [collection, targets] of byCollection) {
    const ids = targets.map(({ id }) => id);
    if (collection === "chatAuthors") {
      throw new ScopeConflicted();
    }
    if (collection === "chatThreadSummaries") {
      const related = await readRows(
        convex,
        ids.map((id) => ({ collection: "chatMessages", id, row: null })),
        signal,
        held,
      );
      found.push(...related);
      continue;
    }
    if (collection === "chatMessages" || collection === "chatReactions") {
      const query =
        collection === "chatMessages"
          ? api.chat.messagesByIds
          : api.chat.reactionsByIds;
      for (const batch of chunkIds(ids, 100)) {
        const reply = await queryReplay(convex, query, { ids: batch }, signal);
        if (reply?.status === "unauthenticated")
          throw new ScopeUnauthenticated();
        if (reply?.status !== "ok") throw new Error("Scope by-ID read failed");
        const rows: ScopeRow[] =
          collection === "chatMessages" ? reply.messages : reply.reactions;
        found.push(...rows.map((row) => ({ collection, id: row._id, row })));
        if (collection === "chatMessages") {
          const returned = new Set(rows.map((row) => row._id));
          const reactions = new Set(
            (reply.reactions as ScopeRow[]).map((row) => row._id),
          );
          const threads = new Set(
            (reply.threads as Array<{ root_id: string }>).map(
              (row) => row.root_id,
            ),
          );
          for (const row of reactionsForMessages(
            held.chatReactions,
            returned,
          )) {
            if (
              typeof row.message_id === "string" &&
              returned.has(row.message_id) &&
              !reactions.has(row._id)
            )
              found.push({
                collection: "chatReactions",
                id: row._id,
                row: null,
              });
          }
          for (const id of batch) {
            if (!threads.has(id))
              found.push({ collection: "chatThreadSummaries", id, row: null });
          }
          for (const [field, sidecar] of Object.entries(chatSidecars)) {
            for (const raw of (reply[field] ?? []) as Record<
              string,
              unknown
            >[]) {
              const id = field === "threads" ? raw.root_id : raw._id;
              if (typeof id === "string")
                found.push({
                  collection: sidecar,
                  id,
                  row: { ...raw, _id: id },
                });
            }
          }
        }
      }
      continue;
    }
    found.push(
      ...(await batchGet(convex, collection, ids, signal)).map((row) => ({
        collection,
        id: String(row._id),
        row,
      })),
    );
  }
  return found;
}

export async function resolveScopeComposition(
  convex: unknown,
  input: CompositionInput,
  signal: AbortSignal,
): Promise<{
  rows: ScopeRowChange[];
  current: () => boolean;
  direct: number;
  refetch: number;
}> {
  const { direct, read, parentOnlyIds } = composeScopeRows(input);
  const settled = new Map<string, { change: ScopeRowChange; start: number }>();
  let requests = new Map(read);
  let byIdsStartSeq = input.freshness.sequence();
  for (const [key, change] of direct)
    settled.set(key, { change, start: byIdsStartSeq });

  for (let attempt = 0; attempt < 3; attempt++) {
    if (signal.aborted) throw signal.reason;
    if (requests.size > 0) {
      byIdsStartSeq = input.freshness.sequence();
      const found = await readRows(
        convex,
        [...requests.values()],
        signal,
        input.held,
      ).catch((error: unknown) => {
        if (error instanceof UnauthenticatedByIds)
          throw new ScopeUnauthenticated();
        throw error;
      });
      for (const [key, change] of requests)
        settled.set(key, {
          change: { ...change, row: null },
          start: byIdsStartSeq,
        });
      for (const change of found)
        settled.set(scopeRowKey(change), { change, start: byIdsStartSeq });
    }
    requests = new Map(
      [...settled]
        .filter(([key, result]) => input.freshness.newer(key, result.start))
        .map(([key, result]) => [key, result.change]),
    );
    if (requests.size === 0) break;
  }
  if (requests.size > 0) throw new ScopeConflicted();

  const lookup: HeldScopeRows = {
    ...input.held,
    chatMessages: { ...input.held.chatMessages },
  };
  for (const { change } of settled.values()) {
    if (change.collection !== "chatMessages") continue;
    const row = change.row;
    const held = input.held.chatMessages?.[change.id];
    if (
      row &&
      rowScopes(change, lookup, input.viewer).some((scope) =>
        input.subscribed.has(scope),
      ) &&
      (held ||
        ((!row.thread_root_id || row.broadcast === true) &&
          (!parentOnlyIds.has(change.id) ||
            input.windowFloor === null ||
            Number(row.created_at) >= input.windowFloor)))
    ) {
      lookup.chatMessages![change.id] = row;
    } else {
      delete lookup.chatMessages![change.id];
    }
  }
  const rows: ScopeRowChange[] = [];
  for (const { change } of settled.values()) {
    const row = change.row;
    if (!row) {
      rows.push(change);
      continue;
    }
    if (change.collection === "chatMessages") {
      if (lookup.chatMessages?.[change.id]) rows.push(change);
      else if (input.held.chatMessages?.[change.id])
        rows.push({ ...change, row: null });
      continue;
    }
    if (
      change.collection === "chatReactions" ||
      change.collection === "chatThreadSummaries"
    ) {
      const message =
        change.collection === "chatReactions" ? row.message_id : change.id;
      if (typeof message !== "string" || !lookup.chatMessages?.[message]) {
        if (input.held[change.collection]?.[change.id])
          rows.push({ ...change, row: null });
        continue;
      }
    }
    if (
      change.collection === "chatAuthors" ||
      rowScopes(change, lookup, input.viewer).some((scope) =>
        input.subscribed.has(scope),
      )
    ) {
      rows.push(change);
    } else {
      rows.push({ ...change, row: null });
    }
  }
  return {
    rows: cascadeChatChanges(rows, lookup, input.held),
    direct: direct.size,
    refetch: read.size,
    current: () =>
      [...settled].every(
        ([key, { start }]) => !input.freshness.newer(key, start),
      ),
  };
}

function cascadeChatChanges(
  rows: ScopeRowChange[],
  after: HeldScopeRows,
  before: HeldScopeRows,
) {
  const changes = new Map(rows.map((row) => [scopeRowKey(row), row]));
  const remove = (collection: ScopeCollection, id: string) => {
    const row = { collection, id, row: null };
    if (!changes.has(scopeRowKey(row))) changes.set(scopeRowKey(row), row);
  };
  const recheckedMessages = new Set(
    rows
      .filter(({ collection }) => collection === "chatMessages")
      .map(({ id }) => id),
  );
  for (const row of reactionsForMessages(
    before.chatReactions,
    recheckedMessages,
  )) {
    if (
      typeof row.message_id === "string" &&
      recheckedMessages.has(row.message_id) &&
      !after.chatMessages?.[row.message_id]
    )
      remove("chatReactions", row._id);
  }
  for (const id of recheckedMessages) {
    if (!after.chatMessages?.[id]) remove("chatThreadSummaries", id);
  }
  return [...changes.values()];
}
