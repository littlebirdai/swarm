import {
  attachSqliteStoreClient,
  sqliteAccountCleared,
  sqliteConnectionChanged,
  sqliteDetach,
  sqliteMayPrepareEmpty,
  sqliteCursorState,
  sqliteGenerationRotated,
} from "./store-runtime";
import { useInboxStore } from "../../inboxStore";
import { stopSyncReplication } from "../../sync-replication";
import { sqliteStorageHealth } from "./storage-health";
import { authPrincipal } from "../../../lib/authPrincipal";
import {
  desktopPanelKind,
  isWindowStoreActive,
  subscribeWindowStoreStart,
} from "../../../lib/windowRole";
import { DOCS_SHOTS } from "../../../lib/docsShots/flag";
import { CACHE_SCHEMA_VERSION } from "../schema";
import type { CacheStorage } from "../storage";
import { createIdbJournalBridge } from "./journal-bridge";
import {
  browserEpochStore,
  browserLocks,
  spawnBrowserWorker,
} from "./browser-transport";
import type { ChannelTransport } from "./protocol";
import {
  createSqliteWorkerClient,
  type SqliteWorkerCacheClient,
} from "./worker-client";

function createBrowserChannelTransport(): ChannelTransport | null {
  const Channel =
    typeof window === "undefined" ? undefined : window.BroadcastChannel;
  if (!Channel) return null;
  return {
    open(channelName, onMessage) {
      const channel = new Channel(channelName);
      const handler = (event: MessageEvent) => onMessage(event.data);
      channel.addEventListener("message", handler);
      return {
        post(data) {
          channel.postMessage(data);
        },
        close() {
          channel.removeEventListener("message", handler);
          channel.close();
        },
      };
    },
  };
}

function browserOpfsSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    !DOCS_SHOTS &&
    typeof Worker !== "undefined" &&
    typeof window.BroadcastChannel !== "undefined" &&
    typeof navigator !== "undefined" &&
    typeof (navigator as { locks?: { request?: unknown } }).locks?.request ===
      "function" &&
    typeof navigator.storage?.getDirectory === "function"
  );
}

let sqliteStorage: SqliteWorkerCacheClient | null = null;
let sqliteJournal: ReturnType<typeof createIdbJournalBridge> | undefined;
const SQLITE_CACHE_SCHEMA_VERSION = CACHE_SCHEMA_VERSION + 1;

export function getSqliteJournal() {
  if (!sqliteJournal) {
    sqliteJournal = createIdbJournalBridge(sqliteStorageHealth.journal);
    sqliteJournal.setRetryEligible?.(false);
  }
  return sqliteJournal;
}

export function getSqliteCacheStorage(): CacheStorage {
  if (!sqliteStorage) {
    sqliteStorage = createSqliteWorkerClient({
      auth: authPrincipal,
      schemaVersion: SQLITE_CACHE_SCHEMA_VERSION,
      panel: desktopPanelKind() !== undefined,
      warmSpare: !isWindowStoreActive(),
      epochStore: browserEpochStore(),
      locks: browserLocks(),
      channelTransport: createBrowserChannelTransport(),
      spawnWorker: spawnBrowserWorker,
      opfsSupported: browserOpfsSupported,
      journal: getSqliteJournal(),
      onConnectionState(state) {
        sqliteStorageHealth.cache(state);
        sqliteConnectionChanged(state);
      },
      onAccountClear: sqliteAccountCleared,
      onGenerationRotated: sqliteGenerationRotated,
      cursorState: sqliteCursorState,
      canPrepareEmpty: sqliteMayPrepareEmpty,
      onDetach: sqliteDetach,
      onFallbackToMemory() {
        stopSyncReplication();
        useInboxStore.getState().demoteScopeReplica(false);
      },
    });
    attachSqliteStoreClient(
      sqliteStorage,
      getSqliteJournal().pruneIncludeLocks,
    );
    if (!isWindowStoreActive()) subscribeWindowStoreStart(sqliteStorage.claim);
  }
  return sqliteStorage;
}
