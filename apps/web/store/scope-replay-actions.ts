import { scopeReplicationHost } from "./sync-replication";
import { forgetUndoRows, sync, type ReplicationUpdate } from "@platform/engine";
import type { InboxStoreState } from "./inboxStore";
import { applyingScopeRows } from "./scope-write-context";
import { withCacheEvictions } from "./cache-eviction";
import {
  adoptScopeReplica,
  type ScopeReplicaDisk,
} from "./scope-replica-hydrate";
import {
  applyProbeAnswer,
  closeRemoved,
  removedRowsWindowId,
  type RemovedRow,
} from "./removed-rows";
import type { ScopeCursor } from "./scope-commit";
import {
  applyReplicatedScopeRemoval,
  applyScopeReplay,
  applyScopeCursors,
  createScopeRecords,
  restoreScopeReplay,
  type ActiveScopeRecords,
} from "./scope-replay-apply";
import type { ScopeReplicaWrite } from "./scope-replica-runtime";
import type { ScopeEntry } from "./scope-sync-state";

export function createScopeReplayActions(get: () => InboxStoreState) {
  return {
    scopeMachine: {},
    removedRows: {},
    scopeRecords: createScopeRecords(),
    applyRemovedRowProbe: sync(function (
      this: InboxStoreState,
      entry: RemovedRow,
      answer: Parameters<typeof applyProbeAnswer>[2],
    ) {
      if (get().removedRows[entry._id] !== entry) return;
      applyProbeAnswer(this.removedRows, this.removedRows[entry._id], answer);
    }),
    closeRemovedScopeRow: sync(function (this: InboxStoreState, key: string) {
      closeRemoved(this.removedRows, removedRowsWindowId(), key);
    }),
    adoptScopeReplica: sync(function (
      this: InboxStoreState,
      disk: ScopeReplicaDisk,
    ) {
      const replica = adoptScopeReplica(this, disk, get() as any);
      restoreScopeReplay(this, replica.records, replica.machine);
    }),
    applyReplicatedScopeCursors: sync(function (
      this: InboxStoreState,
      changes: Record<string, ScopeCursor | null>,
    ) {
      applyScopeCursors(this, changes);
    }),
    applyReplicatedScopeRemoval: sync(function (
      this: InboxStoreState,
      update: ReplicationUpdate,
    ) {
      applyReplicatedScopeRemoval(this, update, get() as any);
      if (update.reason === "revoked")
        forgetUndoRows(new Set(update.ids?.map((id) => `${update.key}:${id}`)));
    }),
    applyReplicatedScopeMachine: sync(function (
      this: InboxStoreState,
      machine: Record<string, ScopeEntry>,
    ) {
      restoreScopeReplay(this, this.scopeRecords, machine);
    }),
    _commitScopeReplay: sync(function (
      this: InboxStoreState,
      write: ScopeReplicaWrite,
    ) {
      applyScopeReplay(this, write);
    }),
    applyScopeReplay(write: ScopeReplicaWrite) {
      const state = get();
      const keys = new Set(write.changes.rows.map((row) => row.collection));
      const removals = write.changes.rows.flatMap(({ collection, id, row }) => {
        const before = (state as any)[collection]?.[id];
        return row === null && before
          ? [{ key: collection, id, observed: before }]
          : [];
      });
      applyingScopeRows(keys, () => {
        if (scopeReplicationHost(String(state.currentUser?._id ?? "")))
          withCacheEvictions(removals, () => state._commitScopeReplay(write));
        else state._commitScopeReplay(write);
      });
      if (write.disk.mode === "revoked")
        forgetUndoRows(new Set(removals.map(({ key, id }) => `${key}:${id}`)));
    },
    restoreScopeReplay: sync(function (
      this: InboxStoreState,
      records: ActiveScopeRecords,
      machine: Record<string, ScopeEntry>,
    ) {
      restoreScopeReplay(this, records, machine);
    }),
  };
}
