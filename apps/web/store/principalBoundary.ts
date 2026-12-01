import { subscribeSqliteStorageHealth } from "./persistence/sqlite/storage-health";
import type { PlatformStoreInternals } from "@platform/engine";
import { watchSharedOutbox } from "./persistence/shared-outbox";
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
let reboot: { keepDispatch: boolean; attempt?: object } | undefined;
let detached = false;

type OutboxRuntime = {
  _setOutboxPaused(paused: boolean): void;
  _drainOutbox(): void;
};

const outboxRuntime = () =>
  useInboxStore.getState() as ReturnType<typeof useInboxStore.getState> &
    OutboxRuntime;

function canBootAfterClear() {
  const phase = sqliteCachePhase();
  return !detached && (phase === "ready" || phase === "memoryOnly");
}

function bootAfterClear() {
  const pending = reboot;
  if (
    !pending ||
    pending.attempt ||
    !authPrincipal.current() ||
    !canBootAfterClear()
  )
    return;
  const epoch = authPrincipal.epoch();
  const cleared = clearCount;
  const attempt = {};
  pending.attempt = attempt;
  const current = () =>
    reboot === pending && pending.attempt === attempt && clearCount === cleared;
  const canContinue = () =>
    authPrincipal.epoch() === epoch && canBootAfterClear();
  queueMicrotask(async () => {
    if (!current()) return;
    if (!canContinue()) {
      pending.attempt = undefined;
      bootAfterClear();
      return;
    }
    const finished = await rebootPersistence();
    if (!current()) return;
    pending.attempt = undefined;
    if (!canContinue()) {
      bootAfterClear();
      return;
    }
    if (finished === false) return;
    reboot = undefined;
    const outbox = outboxRuntime();
    outbox._setOutboxPaused(false);
    if (pending.keepDispatch) outbox._drainOutbox();
  });
}

function clearForReboot(keepDispatch: boolean) {
  outboxRuntime()._setOutboxPaused(true);
  clearAccount(keepDispatch);
  reboot = { keepDispatch };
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
  return bindSqliteStoreRuntime({
    bootDetached() {
      detached = true;
      if (reboot) reboot.attempt = undefined;
    },
    bootResumed() {
      detached = false;
      if (!reboot) return false;
      bootAfterClear();
      return true;
    },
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
    fallbackToMemory() {
      stopSyncReplication();
      useInboxStore.getState().demoteScopeReplica(false);
    },
    generationRotated() {
      useInboxStore.getState().invalidateScopeReplayFloors();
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
  const unbindCacheRuntime = bindCacheRuntime();
  const unsubscribeHealth = subscribeSqliteStorageHealth((health) =>
    useInboxStore.setState(health),
  );
  let stopOutbox: (() => void) | undefined;
  const watchOutbox = (principal: string | null) => {
    stopOutbox?.();
    if (!principal) return;
    const { _trackOutboxEntry, _untrackOutboxEntry } =
      useInboxStore.getState() as unknown as PlatformStoreInternals;
    if (_trackOutboxEntry && _untrackOutboxEntry)
      stopOutbox = watchSharedOutbox(principal, {
        track: _trackOutboxEntry,
        untrack: _untrackOutboxEntry,
      });
  };
  watchOutbox(authPrincipal.current());
  const unsubscribe = authPrincipal.subscribe((change) => {
    onAuthPrincipalChange(change);
    watchOutbox(change.next);
  });
  installed = () => {
    unsubscribe();
    stopOutbox?.();
    unsubscribeHealth();
    unbindCacheRuntime();
    detached = false;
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
