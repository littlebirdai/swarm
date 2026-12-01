import {
  openScopeRows,
  markRemoved,
  clearOnUpsert,
  dropForScope,
  removedRowsWindowId,
} from "./removed-rows";
import {
  applySyncTable,
  type PlatformStoreInternals,
  type ReplicationUpdate,
} from "@platform/engine";
import { initialScope } from "./scope-sync-state";
import { scopeProtectedKeys } from "./scope-removals";
import { scopeCollections, type HeldScopeRows } from "./scope-replay-rows";
import {
  mergeScopeRecords,
  splitProtectedRemovals,
  type ScopeDiskCommit,
  type ScopedCommitRow,
  type ScopeRecords,
} from "./scope-commit";
import type { ScopeReplicaWrite } from "./scope-replica-runtime";
import type { ScopeEntry } from "./scope-sync-state";

export const createScopeRecords = (): ScopeRecords => ({
  cursors: {},
  tombstones: {},
  deferred: {},
});

export function applyScopeReplay(
  state: any,
  { scope, next, disk, changes }: ScopeReplicaWrite,
) {
  const windowId = removedRowsWindowId();
  const open = openScopeRows(state);
  if (disk.mode === "revoked") dropForScope(state.removedRows, windowId, scope);
  for (const [collection, rows] of Map.groupBy(
    changes.rows,
    (row) => row.collection,
  )) {
    const upserts = rows.flatMap(({ row }) => (row === null ? [] : [row]));
    if (upserts.length) {
      const merged = applySyncTable(
        collection,
        upserts,
        state.pending,
        state[collection] ?? {},
        { isDelta: true },
      );
      state[collection] = merged.table;
      state.pending = merged.pending;
    }
    for (const change of rows) {
      const key = `${collection}:${change.id}`;
      if (change.row === null) {
        const held = state[collection]?.[change.id];
        if (
          held &&
          (disk.mode === "delta" || disk.mode === "settle") &&
          open.has(key)
        )
          markRemoved(
            state.removedRows,
            windowId,
            key,
            held,
            scope,
            Date.now(),
          );
        delete state[collection]?.[change.id];
        if (collection === "sessions") {
          delete state.conversations[change.id];
          delete state.messages[change.id];
        }
      } else clearOnUpsert(state.removedRows, windowId, key);
    }
  }
  state.scopeMachine[scope] = next;
  if (disk.cursor !== undefined) {
    state.scopeRecords.cursors = mergeScopeRecords(state.scopeRecords.cursors, {
      [scope]: disk.cursor,
    });
    if (disk.cursor === null) delete state.syncLogScopeStamps[scope];
    else if (next.state === "live")
      state.syncLogScopeStamps[scope] ??= Date.now();
  }
  if (disk.tombstone !== undefined)
    state.scopeRecords.tombstones = mergeScopeRecords(
      state.scopeRecords.tombstones,
      { [scope]: disk.tombstone },
    );
  if (Object.keys(changes.deferrals).length)
    state.scopeRecords.deferred = mergeScopeRecords(
      state.scopeRecords.deferred,
      changes.deferrals,
    );
}

export function restoreScopeReplay(
  state: any,
  records: ScopeRecords,
  machine: Record<string, ScopeEntry>,
) {
  state.scopeRecords = records;
  state.scopeMachine = machine;
  state.syncLogScopeStamps = {};
}

export function applyReplicatedScopeRemoval(
  state: any,
  update: ReplicationUpdate,
  protections: Pick<
    PlatformStoreInternals,
    "_isOutboxProtectionReady" | "_protectedOutboxRows"
  >,
) {
  const scope = update.scope;
  if (!scope || !update.ids?.length) return;
  const collection = update.key as ScopedCommitRow["collection"];
  if (
    !scopeCollections.some((key) => key === collection) &&
    collection !== "docDetails" &&
    collection !== "taskComments" &&
    collection !== "conversations"
  )
    return;
  const disk: ScopeDiskCommit = {
    scope,
    mode:
      update.reason === "revoked"
        ? "revoked"
        : update.reason === "evicted"
          ? "evicted"
          : "delta",
    rows: update.ids.map((id) => ({ collection, id, row: null })),
  };
  const changes = splitProtectedRemovals(
    disk,
    scopeProtectedKeys(state as HeldScopeRows, disk.rows, {
      scopeOutboxReady: protections._isOutboxProtectionReady?.() ?? false,
      activeOutboxKeys: protections._protectedOutboxRows?.() ?? new Set(),
      openRows: disk.mode === "evicted" ? openScopeRows(state) : new Set(),
    }),
  );
  applyScopeReplay(state, {
    scope,
    disk,
    changes,
    next: state.scopeMachine[scope] ?? initialScope,
  });
}
