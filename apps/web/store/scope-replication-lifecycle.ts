import { authPrincipal } from "../lib/authPrincipal";
import type { PlatformStoreInternals, ReplicationUpdate } from "@platform/engine";
import { loadScopeReplica, loadOutboxStrict, PERSISTENCE_AVAILABLE } from "./idb-cache";
import { useInboxStore } from "./inboxStore";
import type { ScopeDeferral } from "./scope-commit";

export function scopeSnapshotOptions(getState: () => any) {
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
      authPrincipal.current() !== opts.principal
    ) {
      opts.finish();
      return;
    }
    const epoch = authPrincipal.epoch();
    const current = () =>
      opts.current() && authPrincipal.epoch() === epoch;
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
      if (protectionReady === false)
        throw new Error("Scope outbox protection unavailable");
      state.adoptScopeReplica(disk);
      opts.finish();
    })().catch(() => {
      if (current()) opts.retry();
    });
}
