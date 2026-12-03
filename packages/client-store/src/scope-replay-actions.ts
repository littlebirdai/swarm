import { scopeCollections, type HeldScopeRows } from "./scope-replay-rows";
import {
  forgetUndoRows,
  sync,
  type PlatformStoreInternals,
  type ReplicationUpdate,
} from "@platform/engine";
import type { InboxStoreState, SyncOpts } from "./inbox-store";
import { applyingScopeRows } from "./scope-write-context";
import { withCacheEvictions } from "./cache-eviction";
import {
  adoptScopeReplica,
  type ScopeReplicaDisk,
} from "./scope-replica-hydrate";
import {
  applyProbeAnswer,
  closeRemoved,
  markRemoved,
  removedRowsWindowId,
  type RemovedRow,
} from "./removed-rows";
import { scopeProtectedKeys } from "./scope-removals";
import type { ScopeCursor } from "./scope-commit";
import {
  applyReplicatedScopeRemoval,
  releaseFollowerScopeRows,
  applyReplicatedScopeState,
  applyScopeReplay,
  applyScopeCursors,
  createScopeRecords,
  restoreScopeReplay,
  type ActiveScopeRecords,
} from "./scope-replay-apply";
import type { ScopeReplicaWrite } from "./scope-replica-runtime";
import { transitionScope, type ScopeEntry } from "./scope-sync-state";

export function createScopeReplayActions(
  get: () => InboxStoreState,
  applyRows: (
    this: InboxStoreState,
    key: string,
    rows: unknown[],
    opts?: SyncOpts,
    useDraftPending?: boolean,
  ) => void,
  retireAck: (
    draft: InboxStoreState,
    scope: string,
    position: number,
    restore: boolean,
  ) => void,
) {
  return {
    syncLogScopeStamps: {},
    stampSyncLogScope: sync(function (this: InboxStoreState, scopeKey: string) {
      this.syncLogScopeStamps[scopeKey] ??= Date.now();
    }),
    invalidateScopeReplayFloors: sync(function (this: InboxStoreState) {
      this.syncLogFloorEpoch += 1;
      this.syncLogScopeStamps = {};
    }),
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
    beginOpenScopeProbe: sync(function (
      this: InboxStoreState,
      collection: string,
      id: string,
    ) {
      const key = `${collection}:${id}`;
      const scope = `user:${this.currentUser?._id ?? ""}`;
      const entry = markRemoved(
        this.removedRows,
        removedRowsWindowId(),
        key,
        { _id: id },
        scope,
        Date.now(),
      );
      entry.bootProbe = true;
    }),
    closeRemovedScopeRow: sync(function (this: InboxStoreState, key: string) {
      closeRemoved(this.removedRows, removedRowsWindowId(), key);
    }),
    _demoteScopeReplica: sync(function (this: InboxStoreState, solo: boolean) {
      for (const [scope, entry] of Object.entries(this.scopeMachine))
        this.scopeMachine[scope] = transitionScope(entry, { type: "DEMOTED" });
      if (solo) {
        this.scopeMachine = {};
        this.scopeRecords = createScopeRecords();
        const candidates = scopeCollections.flatMap((collection) =>
          Object.keys(this[collection]).map((id) => ({
            collection,
            id,
            row: null,
          })),
        );
        const engine = get() as unknown as PlatformStoreInternals;
        const protectedKeys = scopeProtectedKeys(
          this as unknown as HeldScopeRows,
          candidates,
          {
            scopeOutboxReady: engine._isOutboxProtectionReady?.() ?? false,
            activeOutboxKeys: engine._protectedOutboxRows?.() ?? new Set(),
            openRows: new Set(),
          },
        );
        for (const { collection, id } of candidates)
          if (!protectedKeys.has(`${collection}:${id}`))
            delete this[collection][id];
      }
    }),
    demoteScopeReplica(solo: boolean) {
      applyingScopeRows(new Set(scopeCollections), () =>
        get()._demoteScopeReplica(solo),
      );
    },
    _adoptScopeReplica: sync(function (
      this: InboxStoreState,
      disk: ScopeReplicaDisk,
    ) {
      const replica = adoptScopeReplica(this, disk, get() as any);
      restoreScopeReplay(this, replica.records, replica.machine);
    }),
    adoptScopeReplica(disk: ScopeReplicaDisk) {
      applyingScopeRows(new Set(scopeCollections), () =>
        get()._adoptScopeReplica(disk),
      );
      disk.didAdopt?.();
    },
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
    releaseFollowerScopeRows: sync(function (
      this: InboxStoreState,
      keys: readonly string[],
    ) {
      if (this.syncRole === "follower")
        releaseFollowerScopeRows(this, keys, get() as any);
    }),
    applyReplicatedScopeMachine: sync(function (
      this: InboxStoreState,
      machine: Record<string, ScopeEntry>,
    ) {
      applyReplicatedScopeState(this, machine);
    }),
    _commitScopeReplay: sync(function (
      this: InboxStoreState,
      write: ScopeReplicaWrite,
    ) {
      const position = write.disk.cursor?.position;
      if (position !== undefined) retireAck(this, write.scope, position, false);
      applyScopeReplay(this, write, (key, rows) =>
        applyRows.call(this, key, rows, { isDelta: true }, true),
      );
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
        if (write.broadcast)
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
