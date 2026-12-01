import { isConvexId } from "../lib/entityLinks";
import { holdsUnsentComment } from "./store-eviction";
import {
  rowScopes,
  scopeCollections,
  type HeldScopeRows,
  type ScopeRow,
} from "./scope-replay-rows";
import {
  splitProtectedRemovals,
  type ScopeDiskCommit,
  type ScopedCommitRow,
} from "./scope-commit";

const detailKeys = {
  tasks: "taskComments",
  docs: "docDetails",
  sessions: "conversations",
} as const;

type DetailKey = (typeof detailKeys)[keyof typeof detailKeys];

export const scopeRemovalCollections = [
  ...scopeCollections,
  ...Object.values(detailKeys),
];

type ScopeRemovalState = HeldScopeRows &
  Partial<Record<DetailKey, Record<string, ScopeRow>>> & {
    taskComments?: Record<
      string,
      ScopeRow & { comments?: Array<{ _id?: unknown }> }
    >;
    pending?: Record<string, { type?: string }>;
  };

export function scopeRemovalRows(
  state: ScopeRemovalState,
  scope: string,
  subscribed: ReadonlySet<string>,
  viewer: string,
): ScopedCommitRow[] {
  const out: ScopedCommitRow[] = [];
  for (const collection of scopeCollections) {
    for (const row of Object.values(state[collection] ?? {})) {
      const change = { collection, id: row._id, row };
      const claims = rowScopes(change, state, viewer);
      if (
        !claims.includes(scope) ||
        claims.some((claim) => claim !== scope && subscribed.has(claim))
      )
        continue;
      out.push({ ...change, row: null });
      const detail = detailKeys[collection as keyof typeof detailKeys];
      if (detail && state[detail]?.[row._id])
        out.push({
          collection: detail,
          id: row._id,
          row: null,
          parent: { collection, id: row._id },
        });
    }
  }
  for (const [id, row] of Object.entries(state.docDetails ?? {})) {
    if (state.docs?.[id]) continue;
    const claims = rowScopes({ collection: "docs", id, row }, state, viewer);
    if (
      claims.includes(scope) &&
      !claims.some((claim) => claim !== scope && subscribed.has(claim))
    )
      out.push({ collection: "docDetails", id, row: null });
  }
  return out;
}

type RemovalProtection = {
  scopeOutboxReady: boolean;
  activeOutboxKeys: ReadonlySet<string>;
  openRows: ReadonlySet<string>;
};

export function scopeProtectedKeys(
  state: ScopeRemovalState,
  candidates: Iterable<ScopedCommitRow>,
  protection: RemovalProtection,
): ReadonlySet<string> {
  const protectedKeys = new Set(protection.activeOutboxKeys);
  const pendingKeys = new Set<string>();
  for (const [key, pending] of Object.entries(state.pending ?? {})) {
    if (pending.type !== "include" && pending.type !== "field") continue;
    const [collection, id] = key.split(":");
    if (collection && id) pendingKeys.add(`${collection}:${id}`);
  }
  for (const candidate of candidates) {
    const { collection, id } = candidate;
    const key = `${collection}:${id}`;
    const parent =
      candidate.parent &&
      `${candidate.parent.collection}:${candidate.parent.id}`;
    const detail = detailKeys[collection as keyof typeof detailKeys];
    const detailKey = detail && `${detail}:${id}`;
    const row = state[collection]?.[id];
    if (
      !protection.scopeOutboxReady ||
      protection.openRows.has(key) ||
      pendingKeys.has(key) ||
      (parent !== undefined && pendingKeys.has(parent)) ||
      (detailKey &&
        (pendingKeys.has(detailKey) ||
          protection.activeOutboxKeys.has(detailKey))) ||
      (collection !== "chatThreadSummaries" && !isConvexId(id)) ||
      (collection === "chatMessages" &&
        Boolean(row?._failedAt || row?._failReason)) ||
      ((collection === "tasks" || collection === "taskComments") &&
        holdsUnsentComment(state.taskComments?.[id]))
    )
      protectedKeys.add(key);
  }
  return protectedKeys;
}

export function splitDiskScopeRemovals(
  commit: ScopeDiskCommit,
  disk: ScopeRemovalState,
  protectedRows: ReadonlySet<string>,
) {
  if (!commit.claims) return splitProtectedRemovals(commit, protectedRows);
  const { viewer, subscribed } = commit.claims;
  const rows = scopeRemovalRows(
    disk,
    commit.scope,
    new Set(subscribed),
    viewer,
  );
  const byRow = new Map(
    commit.rows.map((row) => [`${row.collection}:${row.id}`, row]),
  );
  for (const row of rows) byRow.set(`${row.collection}:${row.id}`, row);
  const changes = [...byRow.values()];
  return splitProtectedRemovals(
    { ...commit, rows: changes },
    commit.mode === "revoked"
      ? protectedRows
      : scopeProtectedKeys(disk, changes, {
          activeOutboxKeys: protectedRows,
          scopeOutboxReady: true,
          openRows: new Set(),
        }),
  );
}
