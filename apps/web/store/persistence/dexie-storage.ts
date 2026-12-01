import {
  loadScopeRecords,
  loadScopeReplica,
  writeScopeCommit,
} from "./dexie-scope-commit";
export { persistPendingMessageChanges } from "./pendingInputJournal";
export {
  flushPersistence,
  writePatchesToIDB as writePatches,
} from "./collection-writer";
export { setHydrating } from "./hydration";
export { loadCache } from "./boot-loader";
export {
  deleteConversationMessages,
  loadConversationMessages,
  writeConversationMessages,
  writeConversationUserMessages,
} from "./message-cache";
export {
  enqueueDispatch,
  outboxAccountId,
  loadOutbox,
  loadOutboxStrict,
  removeDispatch,
} from "./outbox";
export { purgeLocalCache } from "./purge";

export async function loadPaintCache(): Promise<null> {
  return null;
}

export const scopeStorage = {
  loadRecords: loadScopeRecords,
  loadReplica: loadScopeReplica,
  commit: writeScopeCommit,
};
