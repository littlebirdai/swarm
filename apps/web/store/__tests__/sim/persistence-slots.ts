import type { SlotClass } from "./window-slots";

export function persistenceWindowSlots(
  constant: SlotClass,
  idb: SlotClass,
): Record<string, SlotClass> {
  return {
    "store/persistence/sqlite/memory-fallback.ts:journalKeys": constant,
    "store/persistence/sqlite/memory-fallback.ts:metaKeys": constant,
    "store/persistence/sqlite/patch-payload.ts:journalKeys": constant,
    "store/persistence/sqlite/patch-payload.ts:metaKeys": constant,
    "store/persistence/sqlite/rpc-channel.ts:RETRIABLE_OPS": constant,
    "store/persistence/sqlite/storage.ts:sqliteStorage": idb,
    "store/persistence/sqlite/storage.ts:sqliteJournal": idb,
    "store/persistence/sqlite/store-runtime.ts:hooks": idb,
    "store/persistence/sqlite/store-runtime.ts:client": idb,
    "store/persistence/sqlite/store-runtime.ts:connection": idb,
    "store/persistence/sqlite/store-runtime.ts:detach": idb,
    "store/persistence/sqlite/storage-health.ts:listeners": idb,
    "../../packages/client-store/src/follower-persistence.ts:replicated":
      "transient",
    "store/persistence/shared-outbox.ts:active": "window",
  };
}
