import { _hydrating } from "./persistence/hydration";
import type { ScopeEntry } from "./scope-sync-state";
import type {
  PlatformStoreInternals,
  ReplicationUpdate,
  ReplicationHost,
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

const scopeHosts = new WeakMap<Function, ReplicationHost>();

export function scopeHostFor(key: InboxStoreState["_dispatch"]) {
  return scopeHosts.get(key) ?? null;
}

export function trackScopeHost(key: unknown, host: ReplicationHost) {
  if (typeof key !== "function") return host;
  scopeHosts.set(key, host);
  return {
    ...host,
    stop() {
      if (scopeHosts.get(key) === host) scopeHosts.delete(key);
      host.stop();
    },
  };
}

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

export async function promoteScopeReplica(
  opts: {
    principal: string | null;
    current(): boolean;
    finish(previousDocs: InboxStoreState["docs"]): void;
    retry(): void;
  },
  storage = {
    loadScopeReplica,
    loadOutboxStrict,
    available: () => PERSISTENCE_AVAILABLE,
  },
) {
  if (!opts.current()) return;
  const state = useInboxStore.getState() as InboxStoreState &
    PlatformStoreInternals;
  if (
    !storage.available() ||
    !opts.principal ||
    scopePersistenceAccount.current() !== opts.principal ||
    !state.clientStateInitialized ||
    _hydrating
  ) {
    opts.retry();
    return;
  }
  const epoch = scopePersistenceAccount.epoch();
  const current = () =>
    opts.current() && scopePersistenceAccount.epoch() === epoch;
  try {
    const disk = await storage.loadScopeReplica(current);
    const fresh = () => {
      if (!current()) return false;
      if (disk.generationCurrent?.() !== false) return true;
      opts.retry();
      return false;
    };
    if (!fresh()) return;
    const outbox = await storage.loadOutboxStrict();
    if (!fresh()) return;
    const protectionReady = await state._seedOutboxProtection?.(
      async () => outbox,
    );
    if (!fresh()) return;
    if (protectionReady === false) {
      opts.retry();
      return;
    }
    await state._reconcileOutbox?.(storage.loadOutboxStrict);
    if (!fresh()) return;
    const { docs } = useInboxStore.getState();
    state.adoptScopeReplica(disk);
    opts.finish(docs);
  } catch {
    if (current()) opts.retry();
  }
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
