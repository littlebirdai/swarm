import { expect, test } from "bun:test";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { replaceGlobals } from "../../test-helpers/globals";
import {
  AUTH_JWT_STORAGE_KEY,
  issueFakeToken,
  mapStorage,
} from "./fixtures/fakeAuthToken";

test("memory-only boot leaves orphaned include locks in memory and the journal", async () => {
  const localStorage = mapStorage();
  localStorage.setItem(AUTH_JWT_STORAGE_KEY, issueFakeToken("userA"));
  const restore = replaceGlobals({ window: new EventTarget(), localStorage });
  const { _reopenForTests, db } = await import("../persistence/db");
  const { cacheStorage } = await import("../idb-cache");
  const { rebootPersistence, clearProtectedInboxMemory, useInboxStore } =
    await import("../inboxStore");
  const { sqliteCachePhase } =
    await import("../persistence/sqlite/store-runtime");
  try {
    await _reopenForTests({ indexedDB: new IDBFactory(), IDBKeyRange });
    await rebootPersistence();
    expect(sqliteCachePhase()).toBe("memoryOnly");
    const key = "tasks:optimistic";
    const value = { type: "include", ts: Date.now(), value: null } as const;
    const pending = { [key]: value };
    await cacheStorage.writePatches(
      [{ op: "replace", path: ["pending"], value: pending }],
      { pending },
    );
    await cacheStorage.flushPersistence();
    clearProtectedInboxMemory();
    await rebootPersistence();
    expect(useInboxStore.getState().pending[key]).toEqual(value);
    expect((await db.pendingEntries.get(key))?.value).toEqual(value);
  } finally {
    db.close();
    restore();
  }
});
