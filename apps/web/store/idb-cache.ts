import { authPrincipal } from "../lib/authPrincipal";
import { setHydrating as setPersistenceHydrating } from "./persistence/hydration";
import { outboxAccountId as readOutboxAccountId } from "./persistence/outbox";
import { writeWebPendingInput } from "./persistence/sqlite/web-pending-input";
import {
  createLazySqliteStorage,
  forwardCacheStorage,
} from "./persistence/storage-bindings";
import type { CacheStorage } from "./persistence/storage";

// Web persistence entry. Metro resolves ./idbCache.native.ts on mobile.
export {
  flushLivenessWrites,
  LIVENESS_FLUSH_MS,
} from "./persistence/idb-liveness-lane";
export {
  partitionSessionRetention,
  expireExcludeTombstones,
} from "./cacheRetention";
export {
  CACHE_SCHEMA_VERSION,
  CACHE_SCHEMA_SIGNATURE,
  cacheSchemaSignature,
  isPersistedStoreKey,
} from "./persistence/schema";
export {
  PERSISTENCE_AVAILABLE,
  MISSING_COLLECTION_TABLES,
  _reopenForTests,
  setUpgradeBlockedListener,
} from "./persistence/db";
export { flushPendingMessageJournal } from "./persistence/pendingInputJournal";
export { _cacheOwnerForTests } from "./persistence/ownership";
export { _resetPersistedShadow } from "./persistence/collection-writer";
export { flushConversationMessages } from "./persistence/message-cache";
export { RETIRED_META_KEYS } from "./persistence/boot-loader";
export {
  deleteInBatches,
  RETENTION_DELETE_BATCH,
} from "./persistence/retention";
export {
  salvageLocalFirstV2Data,
  type OutboxEntry,
} from "./persistence/outbox";
export type { CachedConversation } from "./persistence/storage";

export async function readJournalProtectedRows(principal: string) {
  const { getSqliteJournal } = await import("./persistence/sqlite/storage");
  return getSqliteJournal().readProtectedKeys(principal);
}

export async function saveComposerRetry(
  viewer: string,
  key: string,
  value: unknown,
) {
  const { getSqliteJournal } = await import("./persistence/sqlite/storage");
  return getSqliteJournal().saveComposerRetry(viewer, key, value);
}

const lazySqliteStorage = createLazySqliteStorage(
  () => import("./persistence/sqlite/storage"),
  {
    outboxAccountId: readOutboxAccountId,
    persistPendingMessageChanges: writeWebPendingInput,
    setHydrating: setPersistenceHydrating,
  },
  authPrincipal,
);

export const cacheStorage: CacheStorage =
  forwardCacheStorage(lazySqliteStorage);

export const {
  deleteInvalidatedDocDetails,
  enqueueDispatch,
  flushPersistence,
  loadCache,
  deleteConversationMessages,
  loadConversationMessages,
  loadOutbox,
  loadOutboxStrict: strictOutbox,
  scopeStorage,
  outboxAccountId,
  persistPendingMessageChanges,
  purgeLocalCache,
  removeDispatch,
  setHydrating,
  writeConversationMessages,
  writeConversationUserMessages,
  writePatches: writePatchesToIDB,
} = forwardCacheStorage(() => cacheStorage);

export const loadOutboxStrict = strictOutbox!;
export const {
  loadRecords: loadScopeRecords,
  loadReplica: loadScopeReplica,
  commit: writeScopeCommit,
} = scopeStorage!;

export const scopePersistenceAccount = authPrincipal;
