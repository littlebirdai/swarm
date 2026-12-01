import type { ScopeEntry } from "./scope-sync-state";
import type {
  PlatformStoreInternals,
  ReplicationUpdate,
  createReplicationHost,
} from "@platform/engine";
import {
  scopePersistenceAccount,
  loadScopeReplica,
  loadOutboxStrict,
  PERSISTENCE_AVAILABLE,
} from "./idb-cache";
import { useInboxStore, type InboxStoreState } from "./inboxStore";
import type { ScopeCursor, ScopeDeferral } from "./scope-commit";

export function scopeSnapshotOptions(
  getState: () => any,
): Pick<
  Parameters<typeof createReplicationHost>[0],
  "snapshotOmit" | "snapshotRemovals"
> {
  return {
    snapshotOmit: (key, id) =>
      !!getState().scopeRecords?.deferred[`${key}:${id}`],
    snapshotRemovals: () => {
      const { scopeRecords } = getState();
      const removals: ReplicationUpdate[] = Object.values(
        scopeRecords?.deferred ?? {},
      ).map((value) => {
        const { collection, id, scope, reason } = value as ScopeDeferral;
        return {
          key: collection,
          kind: "scopeRemoval",
          ids: [id],
          scope,
          reason: reason === "evicted" ? "evicted" : "deleted",
          cursor: null,
        };
      });
      const cursors = scopeRecords?.cursors;
      if (cursors && Object.keys(cursors).length)
        removals.push({ key: "scopeCursors", hasValue: true, value: cursors });
      return removals;
    },
  };
}

export function promoteScopeReplica(opts: {
  principal: string | null;
  current(): boolean;
  finish(): void;
  retry(): void;
}) {
  if (
    !PERSISTENCE_AVAILABLE ||
    scopePersistenceAccount.current() !== opts.principal
  ) {
    opts.finish();
    return;
  }
  const epoch = scopePersistenceAccount.epoch();
  const current = () =>
    opts.current() && scopePersistenceAccount.epoch() === epoch;
  const state = useInboxStore.getState() as ReturnType<
    typeof useInboxStore.getState
  > &
    PlatformStoreInternals;
  if (!state.clientStateInitialized) {
    opts.retry();
    return;
  }
  void (async () => {
    const disk = await loadScopeReplica(current);
    if (!current()) return;
    const outbox = await loadOutboxStrict();
    if (!current()) return;
    const protectionReady = await state._seedOutboxProtection?.(
      async () => outbox,
    );
    if (!current()) return;
    await state._reconcileOutbox?.(loadOutboxStrict);
    if (!current()) return;
    if (protectionReady === false || disk.generationCurrent?.() === false) {
      opts.retry();
      return;
    }
    state.adoptScopeReplica(disk);
    opts.finish();
  })().catch(() => {
    if (current()) opts.retry();
  });
}

export function applyReplicatedScopeUpdate(
  state: InboxStoreState,
  update: ReplicationUpdate,
  optimistic: boolean,
): boolean {
  if (update.kind === "scopeRemoval") {
    if (!optimistic) state.applyReplicatedScopeRemoval(update);
    return true;
  }
  if (update.key === "scopeMachine") {
    if (!optimistic && update.hasValue && update.value)
      state.applyReplicatedScopeMachine(
        update.value as Record<string, ScopeEntry>,
      );
    return true;
  }
  if (update.key === "scopeCursors") {
    if (!optimistic && update.hasValue && update.value) {
      const cursors = update.value as Record<string, ScopeCursor | null>;
      state.applyReplicatedScopeCursors(cursors);
      for (const [scope, cursor] of Object.entries(cursors))
        if (cursor)
          state.retireAckedPending(scope, cursor.position, { restore: true });
    }
    return true;
  }
  return false;
}
