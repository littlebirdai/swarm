import { subscribeSqliteStorageHealth } from "./persistence/sqlite/storage-health";
// What the store does at an account boundary. The tracker fires synchronously
// at the token write (this window's own) or the storage event (a sibling's),
// before React renders anything for the next account, and everything here
// that must beat that render is synchronous too.
import type { AuthPrincipalChange } from "@platform/auth/web";
import { authPrincipal } from "../lib/authPrincipal";
import { desktopPanelKind, isWindowStoreActive } from "../lib/windowRole";
import { resetReconcileCrawls } from "../hooks/reconcileCrawl";
import { purgeLocalCache } from "./idb-cache";
import {
  bindSqliteStoreRuntime,
  sqliteHandlesAccountChanges,
  sqliteCachePhase,
} from "./persistence/sqlite/store-runtime";
import {
  clearProtectedInboxMemory,
  rebootPersistence,
  useInboxStore,
} from "./inboxStore";
import { registerTestReopen } from "./persistence/db";
import { isElectedSyncHost, stopSyncReplication } from "./sync-replication";

let clearCount = 0;
let reboot: { keepDispatch: boolean; started: boolean } | undefined;

type OutboxRuntime = {
  _setOutboxPaused(paused: boolean): void;
  _drainOutbox(): void;
};

const outboxRuntime = () =>
  useInboxStore.getState() as ReturnType<typeof useInboxStore.getState> &
    OutboxRuntime;

function bootAfterClear() {
  const phase = sqliteCachePhase();
  const pending = reboot;
  if (
    !pending ||
    pending.started ||
    !authPrincipal.current() ||
    (phase !== "ready" && phase !== "memoryOnly")
  )
    return;
  pending.started = true;
  const epoch = authPrincipal.epoch();
  const cleared = clearCount;
  const release = () => {
    if (reboot !== pending || clearCount !== cleared) return;
    if (authPrincipal.epoch() !== epoch) {
      pending.started = false;
      bootAfterClear();
      return;
    }
    reboot = undefined;
    if (sqliteCachePhase() !== "purging") {
      const outbox = outboxRuntime();
      outbox._setOutboxPaused(false);
      if (pending.keepDispatch) outbox._drainOutbox();
    }
  };
  queueMicrotask(async () => {
    if (reboot !== pending || authPrincipal.epoch() !== epoch) {
      if (reboot === pending) {
        pending.started = false;
        bootAfterClear();
      }
      return;
    }
    try {
      await rebootPersistence();
    } finally {
      release();
    }
  });
}

function clearForReboot(keepDispatch: boolean) {
  outboxRuntime()._setOutboxPaused(true);
  clearAccount(keepDispatch);
  reboot = { keepDispatch, started: false };
  bootAfterClear();
}

function clearAccount(keepDispatch: boolean) {
  clearCount++;
  stopSyncReplication();
  clearProtectedInboxMemory(keepDispatch);
  resetReconcileCrawls();
}

export function onAuthPrincipalChange({
  source,
  previous,
  next,
}: AuthPrincipalChange): void {
  if (!isWindowStoreActive()) return;
  if (sqliteHandlesAccountChanges()) {
    if (
      source === "own" &&
      previous === null &&
      next !== null &&
      authPrincipal.tokenState() === "named" &&
      !reboot
    ) {
      clearForReboot(false);
    }
    return;
  }
  if (source === "own" && previous !== null) {
    clearForReboot(false);
    void purgeLocalCache({
      reason: next === null ? "sign-out" : "left-account",
    }).catch(() => {});
  } else {
    clearAccount(false);
    if (next !== null) void rebootPersistence();
  }
}

function bindCacheRuntime() {
  bindSqliteStoreRuntime({
    clear(keepDispatch) {
      if (!isWindowStoreActive()) return;
      if (sqliteCachePhase() === "signedOut") {
        clearAccount(keepDispatch);
        return;
      }
      clearForReboot(keepDispatch);
    },
    state(kind) {
      const state = useInboxStore.getState();
      const notify = kind === "memoryOnly";
      if (
        (notify || kind === "ready" || kind === "signedOut") &&
        state.cacheMemoryOnly !== notify
      )
        useInboxStore.setState({ cacheMemoryOnly: notify });
      if (kind === "signedOut") reboot = undefined;
      outboxRuntime()._setOutboxPaused(kind === "purging" || Boolean(reboot));
      bootAfterClear();
    },
    canPrepareEmpty: isElectedSyncHost,
    generationRotated() {
      useInboxStore.setState((state) => ({
        syncLogFloorEpoch: state.syncLogFloorEpoch + 1,
        syncLogScopeStamps: {},
      }));
    },
    cursorState() {
      const state = useInboxStore.getState();
      return {
        host:
          state.syncRole === "host" &&
          !state.cacheMemoryOnly &&
          desktopPanelKind() === undefined,
        state: state as unknown as Record<string, unknown>,
        evicted: new Set(state.evictedCollections),
      };
    },
  });
}

let installed: (() => void) | null = null;
/** Subscribe the store to the window's principal tracker. Idempotent. */
export function installAuthPrincipalBoundary(): () => void {
  if (installed) return installed;
  bindCacheRuntime();
  const unsubscribe = authPrincipal.subscribe(onAuthPrincipalChange);
  const unsubscribeHealth = subscribeSqliteStorageHealth((health) =>
    useInboxStore.setState(health),
  );
  installed = () => {
    unsubscribe();
    unsubscribeHealth();
    reboot = undefined;
    outboxRuntime()._setOutboxPaused(false);
    installed = null;
  };
  return installed;
}

export function uninstallAuthPrincipalBoundary(): void {
  installed?.();
}

registerTestReopen(uninstallAuthPrincipalBoundary);
