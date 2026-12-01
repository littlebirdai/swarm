import { findEntityRow } from "./scope-subscription-candidates";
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

export type RemovedRows = Record<string, RemovedRow>;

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
  now = Date.now(),
) {
  const prefix = windowId + ":";
  for (const entry of Object.values(rows)) {
    if (
      revoked.has(entry.scope) ||
      (!entry._id.startsWith(prefix) &&
        now - entry.at > 7 * 24 * 60 * 60 * 1000) ||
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

export function openScopeRows(state: {
  scopeViewTargets: Record<string, readonly { kind: string; id: string }[]>;
  tasks?: Record<string, any>;
  plans?: Record<string, any>;
  docs?: Record<string, any>;
  projects?: Record<string, any>;
}) {
  const rows = new Set<string>();
  for (const targets of Object.values(state.scopeViewTargets)) {
    for (const { kind, id } of targets) {
      if (
        kind !== "task" &&
        kind !== "doc" &&
        kind !== "plan" &&
        kind !== "project"
      )
        continue;
      const collection = `${kind}s` as "tasks" | "docs" | "plans" | "projects";
      const row = findEntityRow(state[collection], id);
      rows.add(`${collection}:${row?._id ?? id}`);
    }
  }
  return rows;
}

let localWindowId: string | undefined;

export function removedRowsWindowId(): string {
  if (localWindowId) return localWindowId;
  localWindowId = crypto.randomUUID();
  try {
    const stored = globalThis.sessionStorage?.getItem("codecast-window-id");
    if (stored) localWindowId = stored;
    else
      globalThis.sessionStorage?.setItem("codecast-window-id", localWindowId);
  } catch {}
  return localWindowId;
}

type TargetRows = Record<string, Record<string, ScopeRow>> & {
  removedRows: RemovedRows;
};

export function resolveRowTargets(
  state: TargetRows,
  collection: string,
  ...refs: (string | null | undefined)[]
): string[] {
  const wanted = new Set(refs.filter(Boolean));
  const start = `${removedRowsWindowId()}:${collection}:`;
  const live = Object.values(state[collection] ?? {});
  const removed = Object.values(state.removedRows ?? {}).filter((entry) =>
    entry._id.startsWith(start),
  );
  const ids = new Set<string>();
  for (const row of live) {
    if (wanted.has(row._id) || wanted.has(row.short_id as string))
      ids.add(row._id);
  }
  for (const { row, shortId } of removed) {
    if (wanted.has(row._id) || wanted.has(shortId)) ids.add(row._id);
  }
  return [...ids].map((id) => `${collection}:${id}`);
}

export function taskWriteTargets(
  state: TargetRows,
  ref: string,
  options?: { cascade?: boolean; parent?: string },
) {
  const taskKeys = resolveRowTargets(state, "tasks", ref);
  const result = new Set([
    ...taskKeys,
    ...resolveRowTargets(state, "tasks", options?.parent),
  ]);
  if (!options?.cascade) return [...result];
  const prefix = `${removedRowsWindowId()}:tasks:`;
  const tasks = [
    ...Object.values(state.tasks ?? {}),
    ...Object.values(state.removedRows ?? {})
      .filter((entry) => entry._id.startsWith(prefix))
      .map((entry) => entry.row),
  ];
  const byParent = Map.groupBy(tasks, (row) => row.parent_id);
  for (const parent of taskKeys) {
    for (const child of byParent.get(parent.slice(6)) ?? []) {
      const childKey = `tasks:${child._id}`;
      if (result.has(childKey)) continue;
      result.add(childKey);
      taskKeys.push(childKey);
    }
  }
  return [...result];
}

export function findRemovedRow(
  rows: RemovedRows,
  collection: string,
  ref: string,
) {
  const prefix = `${removedRowsWindowId()}:${collection}:`;
  return (
    rows[prefix + ref] ??
    Object.values(rows).find(
      (entry) => entry._id.startsWith(prefix) && entry.shortId === ref,
    )
  );
}

export function __removedRowsWindowBindings() {
  return {
    get: () => localWindowId,
    set: (value: string | undefined) => {
      localWindowId = value;
    },
    fresh: () => undefined,
  };
}
