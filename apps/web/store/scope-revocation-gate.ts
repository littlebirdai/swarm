import type { Patch } from "mutative";
import { revokedFeedKeys } from "./scope-revocation-tables";
import { isKnownHomeScope, revokedScopeOfRow } from "./scope-row-home";
import { isSubscribed, type ScopeEntry } from "./scope-sync-state";
import {
  rowScopes,
  type HeldScopeRows,
  type ScopeCollection,
} from "./scope-replay-rows";

const REVOCATION_GATED: Readonly<Record<string, true>> = {
  tasks: true,
  docs: true,
  plans: true,
  chatMessages: true,
  chatReactions: true,
  chatThreadSummaries: true,
  projects: true,
  docDetails: true,
  taskComments: true,
};

export function isRevocationGated(collection: string): boolean {
  return REVOCATION_GATED[collection] === true;
}

type RevocationState = {
  scopeMachine?: Record<string, ScopeEntry>;
  tasks?: Record<string, unknown>;
  currentUser?: { _id?: string };
};

const revokedScopesMemo = new WeakMap<object, ReadonlySet<string> | null>();

export function activeRevokedScopes(
  state: RevocationState,
): ReadonlySet<string> | null {
  const machine = state.scopeMachine;
  if (!machine) return null;
  const cached = revokedScopesMemo.get(machine);
  if (cached !== undefined) return cached;
  const revoked = Object.keys(machine).filter(
    (scope) => isKnownHomeScope(scope) && machine[scope].tombstoned,
  );
  const result = revoked.length ? new Set(revoked) : null;
  revokedScopesMemo.set(machine, result);
  return result;
}

function stateRowRevokedScope(
  state: RevocationState,
  collection: string,
  row: any,
  revoked: ReadonlySet<string>,
): string | null {
  const kind =
    collection === "taskComments"
      ? "tasks"
      : collection === "docDetails"
        ? "docs"
        : collection;
  const source =
    collection === "taskComments" ? state.tasks?.[String(row?._id)] : row;
  if (!source && collection === "taskComments")
    return (
      [...revoked].find(
        (scope) => scope.startsWith("dir:") || scope.startsWith("project:"),
      ) ?? null
    );
  if (!source || typeof source !== "object") return null;
  const claims = rowScopes(
    {
      collection: kind as ScopeCollection,
      id: String(row?._id),
      row: source as any,
    },
    state as HeldScopeRows,
    state.currentUser?._id ?? "",
  );
  if (
    claims.some(
      (scope) =>
        !revoked.has(scope) && isSubscribed(state.scopeMachine?.[scope]),
    )
  )
    return null;
  return claims.find((scope) => revoked.has(scope)) ?? null;
}

export function rowInRevokedScope(
  state: Parameters<typeof activeRevokedScopes>[0],
  collection: string,
  row: any,
): boolean {
  if (!isRevocationGated(collection) || !row || typeof row !== "object")
    return false;
  const revoked = activeRevokedScopes(state);
  return (
    !!revoked && stateRowRevokedScope(state, collection, row, revoked) !== null
  );
}

export function dropRevokedRows<T>(
  state: Parameters<typeof activeRevokedScopes>[0],
  collection: string,
  incoming: T,
): T {
  if (!isRevocationGated(collection) || !Array.isArray(incoming))
    return incoming;
  const revoked = activeRevokedScopes(state);
  if (!revoked) return incoming;
  const kept = incoming.filter(
    (row) =>
      !row ||
      typeof row !== "object" ||
      stateRowRevokedScope(state, collection, row, revoked) === null,
  );
  return (kept.length === incoming.length ? incoming : kept) as T;
}

export function dropRevokedRowMap<T>(
  state: Parameters<typeof activeRevokedScopes>[0],
  collection: string,
  rows: T,
): T {
  if (collection === "feedConversations" && rows && typeof rows === "object") {
    const revoked = activeRevokedScopes(state);
    const gone = revoked
      ? revokedFeedKeys(rows as Record<string, unknown>, revoked)
      : [];
    if (gone.length === 0) return rows;
    const kept = { ...(rows as Record<string, unknown>) };
    for (const key of gone) delete kept[key];
    return kept as T;
  }
  if (!isRevocationGated(collection) || !rows || typeof rows !== "object")
    return rows;
  if (Array.isArray(rows)) return dropRevokedRows(state, collection, rows);
  const revoked = activeRevokedScopes(state);
  if (!revoked) return rows;
  let out: Record<string, unknown> | null = null;
  for (const [id, row] of Object.entries(rows as Record<string, unknown>)) {
    if (stateRowRevokedScope(state, collection, row, revoked) === null)
      continue;
    out ??= { ...(rows as Record<string, unknown>) };
    delete out[id];
  }
  return (out ?? rows) as T;
}

function gatedIds(
  nextState: Record<string, any>,
  patches: readonly Patch[],
  revoked: ReadonlySet<string>,
): Map<string, Map<string, string>> | null {
  let out: Map<string, Map<string, string>> | null = null;
  const consider = (key: string, id: string) => {
    const row = nextState[key]?.[id];
    if (!row || typeof row !== "object") return;
    const scope = stateRowRevokedScope(nextState, key, row, revoked);
    if (!scope) return;
    out ??= new Map();
    let ids = out.get(key);
    if (!ids) out.set(key, (ids = new Map()));
    ids.set(id, scope);
  };
  for (const patch of patches) {
    const path = patch.path as Array<string | number>;
    const key = String(path[0]);
    if (!isRevocationGated(key)) continue;
    if (path.length === 1) {
      for (const id in nextState[key] ?? {}) consider(key, id);
      continue;
    }
    if (patch.op === "remove" && path.length === 2) continue;
    consider(key, String(path[1]));
  }
  return out;
}

const MENTION_KINDS = ["tasks", "docs", "plans"] as const;

function gateDerivedKeys(
  next: Record<string, any>,
  patches: readonly Patch[],
  revoked: ReadonlySet<string>,
  extra: Patch[],
): boolean {
  let changed = false;
  let feedsCopied = false;
  for (const patch of patches) {
    const path = patch.path as Array<string | number>;
    if (path[0] === "feedConversations") {
      const feeds = next.feedConversations ?? {};
      const keys = path.length > 1 ? [String(path[1])] : Object.keys(feeds);
      for (const feedKey of keys) {
        const team = feedKey.split("|")[0];
        if (!(feedKey in feeds) || !revoked.has(`dir:${team}`)) continue;
        if (!feedsCopied) {
          next.feedConversations = { ...feeds };
          feedsCopied = true;
        }
        delete next.feedConversations[feedKey];
        extra.push({ op: "remove", path: ["feedConversations", feedKey] });
        changed = true;
      }
    } else if (path[0] === "mentionIndex") {
      const index = next.mentionIndex;
      if (!index) continue;
      const kinds = path.length > 1 ? [String(path[1])] : [...MENTION_KINDS];
      for (const kind of kinds) {
        const rows = index[kind];
        if (!rows) continue;
        const kept: Record<string, unknown> = {};
        let dropped = false;
        for (const [id, row] of Object.entries(rows)) {
          if (revokedScopeOfRow(kind, row, revoked)) dropped = true;
          else kept[id] = row;
        }
        if (!dropped) continue;
        next.mentionIndex = { ...next.mentionIndex, [kind]: kept };
        extra.push({
          op: "replace",
          path: ["mentionIndex", kind],
          value: kept,
        });
        changed = true;
      }
    }
  }
  return changed;
}

const DETAIL_OF_GATED_PARENT: ReadonlyArray<[string, string]> = [
  ["tasks", "taskComments"],
  ["docs", "docDetails"],
];

export function gateRevokedCommit(commit: {
  state: any;
  nextState: any;
  patches: Patch[];
}): { nextState: any; patches: Patch[] } | null {
  const revoked = activeRevokedScopes(commit.nextState);
  if (!revoked) return null;
  const hits = gatedIds(commit.nextState, commit.patches, revoked);
  const derivedTouched = commit.patches.some(
    (p) => p.path[0] === "feedConversations" || p.path[0] === "mentionIndex",
  );
  if (!hits && !derivedTouched) return null;
  const next: Record<string, any> = { ...commit.nextState };
  const derived: Patch[] = [];
  const derivedChanged = gateDerivedKeys(
    next,
    commit.patches,
    revoked,
    derived,
  );
  if (!hits)
    return derivedChanged ? { nextState: next, patches: derived } : null;
  const extra: Patch[] = [];
  for (const [parent, detail] of DETAIL_OF_GATED_PARENT) {
    const parents = hits.get(parent);
    if (!parents) continue;
    for (const [id, scope] of parents) {
      if (next[detail]?.[id] === undefined) continue;
      let details = hits.get(detail);
      if (!details) hits.set(detail, (details = new Map()));
      details.set(id, scope);
    }
  }
  for (const [key, ids] of hits) {
    const rows = { ...next[key] };
    for (const id of ids.keys()) {
      delete rows[id];
      extra.push({ op: "remove", path: [key, id] });
    }
    next[key] = rows;
  }
  return { nextState: next, patches: [...derived, ...extra] };
}

export function rowRevokedNow(
  state: Parameters<typeof activeRevokedScopes>[0],
  collection: string,
  row: unknown,
): boolean {
  const revoked = activeRevokedScopes(state);
  return (
    !!revoked && stateRowRevokedScope(state, collection, row, revoked) !== null
  );
}
