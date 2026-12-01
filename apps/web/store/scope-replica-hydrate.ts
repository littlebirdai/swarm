import type { ScopeRecords, ScopedCommitRow } from "./scope-commit";
import { openScopeRows, removedRowsWindowId, dropAtBoot } from "./removed-rows";
import { scopeProtectedKeys } from "./scope-removals";
import {
  rowScopes,
  type HeldScopeRows,
  type ScopeCollection,
  type ScopeRow,
} from "./scope-replay-rows";
import {
  initialScope,
  isSubscribed,
  transitionScope,
} from "./scope-sync-state";
import type { InboxStoreState } from "./inboxStore";
import type { PlatformStoreInternals } from "@platform/engine";

export type ScopeReplicaDisk = {
  records: ScopeRecords;
  rows: HeldScopeRows;
  generationCurrent?(): boolean;
};

export function adoptScopeReplica(
  state: InboxStoreState,
  disk: ScopeReplicaDisk,
  protections: PlatformStoreInternals,
) {
  const { records } = disk;
  const scopes = new Set([
    ...Object.keys(state.scopeMachine),
    ...Object.keys(records.tombstones),
    ...Object.keys(records.cursors),
  ]);
  const machine = Object.fromEntries(
    [...scopes].map((scope) => {
      const existing = state.scopeMachine[scope] ?? initialScope;
      const tombstone = records.tombstones[scope];
      const next = tombstone
        ? transitionScope(existing, { type: "HYDRATED_FROM_DISK", tombstone })
        : transitionScope(existing, { type: "PROMOTED" });
      return [scope, next];
    }),
  );
  const revoked = new Set(Object.keys(records.tombstones));
  const candidates: ScopedCommitRow[] = [];
  for (const collection of Object.keys(disk.rows) as ScopeCollection[]) {
    const current = (state as unknown as HeldScopeRows)[collection] ?? {};
    for (const id of Object.keys(current))
      candidates.push({ collection, id, row: null });
  }
  const open = openScopeRows(state);
  const protectedRows = scopeProtectedKeys(
    state as unknown as HeldScopeRows,
    candidates,
    {
      scopeOutboxReady: protections._isOutboxProtectionReady?.() ?? false,
      activeOutboxKeys: protections._protectedOutboxRows?.() ?? new Set(),
      openRows: open,
    },
  );
  const deferred = { ...records.deferred };
  for (const [key, rows] of Object.entries(disk.rows) as [
    ScopeCollection,
    Record<string, ScopeRow>,
  ][]) {
    const collection = key as ScopeCollection;
    const held = (state as unknown as HeldScopeRows)[collection] ?? {};
    const merged = { ...rows };
    for (const [id, row] of Object.entries({ ...rows, ...held })) {
      const claims = rowScopes(
        { collection, id, row },
        disk.rows,
        String(state.currentUser?._id),
      );
      if (
        claims.some((scope) => revoked.has(scope)) &&
        !claims.some(
          (scope) => !revoked.has(scope) && isSubscribed(machine[scope]),
        )
      ) {
        delete merged[id];
        continue;
      }
      const rowKey = `${collection}:${id}`;
      if (!held[id]) continue;
      if (!claims.some((scope) => records.cursors[scope])) {
        merged[id] = held[id];
        continue;
      }
      if (!protectedRows.has(rowKey)) continue;
      if (!rows[id] && !deferred[rowKey]) {
        const scope = claims.find((name) => records.cursors[name]);
        if (scope)
          deferred[rowKey] = { scope, collection, id, reason: "pruned" };
      }
      merged[id] = held[id];
    }
    (state as unknown as HeldScopeRows)[collection] = merged;
  }
  dropAtBoot(state.removedRows, removedRowsWindowId(), open, revoked);
  return { machine, records: { cursors: records.cursors, deferred } };
}
