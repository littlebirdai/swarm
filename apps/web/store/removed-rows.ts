import type { ScopeRow } from "./scope-replay-rows";

export type RemovedRow = {
  _id: string;
  mark: "probing" | "deleted" | "moved";
  movedTo?: string;
  row: ScopeRow;
  shortId?: string;
  scope: string;
  at: number;
};

type RemovedRows = Record<string, RemovedRow>;

const key = (windowId: string, rowKey: string) => `${windowId}:${rowKey}`;

export function markRemoved(
  rows: RemovedRows,
  windowId: string,
  rowKey: string,
  row: ScopeRow,
  scope: string,
  now: number,
) {
  const _id = key(windowId, rowKey);
  const shortId = typeof row.short_id === "string" ? row.short_id : undefined;
  rows[_id] = { _id, mark: "probing", scope, row, shortId, at: now };
  return rows[_id];
}

export function applyProbeAnswer(
  rows: RemovedRows,
  expected: RemovedRow,
  result:
    | { status: "unauthenticated" }
    | { status: "ok"; outcome: "present" | "deleted" }
    | { status: "ok"; outcome: "moved"; movedTo: string },
) {
  if (rows[expected._id] !== expected || result.status === "unauthenticated")
    return;
  if (result.outcome === "present") delete rows[expected._id];
  else if (result.outcome === "moved")
    rows[expected._id] = {
      ...expected,
      mark: "moved",
      movedTo: result.movedTo,
    };
  else rows[expected._id] = { ...expected, mark: "deleted" };
}

export function closeRemoved(
  rows: RemovedRows,
  windowId: string,
  rowKey: string,
) {
  delete rows[key(windowId, rowKey)];
}

export function clearOnUpsert(
  rows: RemovedRows,
  windowId: string,
  rowKey: string,
) {
  closeRemoved(rows, windowId, rowKey);
}

export function dropForScope(
  rows: RemovedRows,
  windowId: string,
  scope: string,
) {
  const prefix = windowId + ":";
  for (const entry of Object.values(rows))
    if (entry._id.startsWith(prefix) && entry.scope === scope)
      delete rows[entry._id];
}

export function dropAtBoot(
  rows: RemovedRows,
  windowId: string,
  open: ReadonlySet<string>,
  revoked: ReadonlySet<string>,
) {
  const prefix = windowId + ":";
  for (const entry of Object.values(rows)) {
    if (
      revoked.has(entry.scope) ||
      (entry._id.startsWith(prefix) &&
        !open.has(entry._id.slice(prefix.length)))
    )
      delete rows[entry._id];
  }
}

export function writeRefusal(
  rows: RemovedRows,
  windowId: string,
  targets: readonly string[],
) {
  const paired: Record<string, string> = {
    docDetails: "docs",
    taskComments: "tasks",
  };
  for (const target of targets) {
    const [collection, id] = target.split(":");
    const parent = paired[collection];
    if (
      rows[key(windowId, target)] ||
      (parent && rows[key(windowId, `${parent}:${id}`)])
    )
      return target;
  }
  return null;
}
