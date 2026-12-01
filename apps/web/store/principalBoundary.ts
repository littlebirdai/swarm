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
} from "./persistence/sqlite/store-runtime";
import {
  clearProtectedInboxMemory,
  rebootPersistence,
  useInboxStore,
} from "./inboxStore";
import { registerTestReopen } from "./persistence/db";
import { stopSyncReplication } from "./sync-replication";

let reboot: { keepDispatch: boolean } | undefined;

function clearAccount(keepDispatch: boolean) {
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
      clearAccount(false);
      reboot = { keepDispatch: false };
    }
    return;
  }
  clearAccount(false);
  if (source === "own" && previous !== null) {
    void purgeLocalCache({
      reason: next === null ? "sign-out" : "left-account",
    })
      .then(() => {
        if (authPrincipal.current() === next && next) rebootPersistence();
      })
      .catch(() => {});
  } else if (next !== null) rebootPersistence();
}

function bindCacheRuntime() {
  bindSqliteStoreRuntime({
    clear(keepDispatch) {
      if (!isWindowStoreActive()) return;
      clearAccount(keepDispatch);
      reboot = { keepDispatch };
    },
    state(kind) {
      const state = useInboxStore.getState();
      const notify = kind === "memoryOnly";
      if (
        (notify || kind === "ready" || kind === "signedOut") &&
        state.cacheMemoryOnly !== notify
      )
        useInboxStore.setState({ cacheMemoryOnly: notify });
      (state as any)._setOutboxPaused?.(
        kind === "purging" ||
          (Boolean(reboot) && kind !== "ready" && kind !== "memoryOnly"),
      );
      if (kind === "signedOut") reboot = undefined;
      if (!reboot || (kind !== "ready" && kind !== "memoryOnly")) return;
      const { keepDispatch } = reboot;
      const epoch = authPrincipal.epoch();
      const floorEpoch = state.syncLogFloorEpoch;
      reboot = undefined;
      queueMicrotask(async () => {
        if (!authPrincipal.current() || authPrincipal.epoch() !== epoch) return;
        await rebootPersistence();
        const current = useInboxStore.getState();
        if (
          keepDispatch &&
          authPrincipal.epoch() === epoch &&
          current.syncLogFloorEpoch === floorEpoch
        )
          (
            current as typeof current & { _drainOutbox?(): void }
          )._drainOutbox?.();
      });
    },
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
    installed = null;
  };
  return installed;
}

export function uninstallAuthPrincipalBoundary(): void {
  installed?.();
}

registerTestReopen(uninstallAuthPrincipalBoundary);
