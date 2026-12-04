import {
  configureStorePersistence,
  type StorePersistenceAdapter,
} from "@codecast/client-store/store-persistence";
import {
  CACHE_SCHEMA_VERSION,
  PERSISTENCE_AVAILABLE,
  cacheStorage,
  loadOutboxStrict,
  loadScopeRecords,
  loadScopeReplica,
  scopePersistenceAccount,
  setUpgradeBlockedListener,
} from "../store/idb-cache";
import { createFollowerPersistenceWriter } from "../store/follower-persistence-writer";
import {
  compactPersistedDocDetails,
  persistedDocDetailWorkspace,
  pruneCachedDocDetails,
  readCachedDocDetailIds,
  readCachedDocDetails,
} from "../store/doc-detail-disk";
import {
  cursorCollections,
  sqliteAdoptCursor,
  sqliteAfterDetach,
  sqliteBackCursor,
  sqliteInboxBootDetached,
  sqliteInboxBootResumed,
  sqliteInvalidateCursor,
  sqlitePruneIncludeLocks,
  sqliteReadyEpoch,
} from "../store/persistence/sqlite/store-runtime";
import { sqliteStorageHealth } from "../store/persistence/sqlite/storage-health";

export const webStorePersistence: StorePersistenceAdapter = {
  available: () => PERSISTENCE_AVAILABLE,
  schemaVersion: () => CACHE_SCHEMA_VERSION,
  cacheStorage: () => cacheStorage,
  account: () => scopePersistenceAccount,
  loadScopeRecords: (fence) => loadScopeRecords(fence),
  loadScopeReplica: (fence) => loadScopeReplica(fence),
  loadOutboxStrict: () => loadOutboxStrict(),
  setUpgradeBlockedListener,
  createFollowerWriter: createFollowerPersistenceWriter,
  storageStalled: (stalled) => sqliteStorageHealth.stall(stalled),
  storageBlocked: (blocked) => sqliteStorageHealth.block(blocked),
  sqliteReadyEpoch,
  sqlitePruneIncludeLocks,
  sqliteInboxBootDetached: () => {
    sqliteInboxBootDetached();
  },
  sqliteInboxBootResumed,
  sqliteAfterDetach,
  sqliteBackCursor: () => {
    sqliteBackCursor();
  },
  sqliteAdoptCursor: (source) => {
    sqliteAdoptCursor(source);
  },
  sqliteInvalidateCursor: () => {
    sqliteInvalidateCursor();
  },
  cursorCollections: () => cursorCollections,
  readCachedDocDetails,
  readCachedDocDetailIds,
  persistedDocDetailWorkspace,
  compactPersistedDocDetails,
  pruneCachedDocDetails,
};

export function configureWebStorePersistence(): void {
  configureStorePersistence(webStorePersistence);
}

configureWebStorePersistence();
