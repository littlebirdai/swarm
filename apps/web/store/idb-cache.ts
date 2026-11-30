import { authPrincipal } from "../lib/authPrincipal";
import { setHydrating as setPersistenceHydrating } from "./persistence/hydration";
import { outboxAccountId as readOutboxAccountId } from "./persistence/outbox";
import { writeWebPendingInput } from "./persistence/sqlite/web-pending-input";
import {
  createLazySqliteStorage,
  forwardCacheStorage,
} from "./persistence/storage-bindings";
import type { CacheStorage } from "./persistence/storage";

export {
  partitionSessionRetention,
  expireExcludeTombstones,
} from "./cacheRetention";
export {
  CACHE_SCHEMA_VERSION,
  CACHE_SCHEMA_SIGNATURE,
  RETIRED_META_KEYS,
  cacheSchemaSignature,
  isPersistedStoreKey,
} from "./persistence/schema";
export {
  PERSISTENCE_AVAILABLE,
  _reopenForTests,
  setUpgradeBlockedListener,
} from "./persistence/db";
export { flushPendingMessageJournal } from "./persistence/pendingInputJournal";
export { _cacheOwnerForTests } from "./persistence/ownership";
export {
  deleteInBatches,
  RETENTION_DELETE_BATCH,
} from "./persistence/retention";
export type { OutboxEntry } from "./persistence/outbox";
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
