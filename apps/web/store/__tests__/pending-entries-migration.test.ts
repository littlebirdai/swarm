import { loadCache } from "../persistence/boot-loader";

import { decodeOutboxRow } from "../persistence/outbox-row";
import { CACHE_SCHEMA_VERSION } from "../persistence/schema";
import "fake-indexeddb/auto";
import {
  installSignedInPrincipal,
  TEST_PRINCIPAL,
} from "./fixtures/signedInPrincipal";
import { authPrincipal } from "../../lib/authPrincipal";
import { AUTH_JWT_STORAGE_KEY } from "./fixtures/fakeAuthToken";
import { expect, spyOn, test } from "bun:test";
import Dexie from "dexie";
import { IDBFactory, IDBKeyRange, IDBObjectStore } from "fake-indexeddb";
import { db, _reopenForTests } from "../persistence/db";
import { SYSTEM_TABLES, WEB_COLLECTION_INDEXES } from "../persistence/schema";

test("a cache reset with an empty outbox rolls back on failure and clears stale rows on retry", async () => {
  const indexedDB = new IDBFactory();
  const legacy = new Dexie(db.name, { indexedDB, IDBKeyRange });
  const { pendingEntries: _, ...oldTables } = SYSTEM_TABLES;
  legacy.version(113).stores({ ...WEB_COLLECTION_INDEXES, ...oldTables });
  const pending = {
    "docs:first:title": { type: "field", value: "local", ts: 1 },
    "docs:second": { type: "exclude", ts: 2 },
  };
  try {
    await legacy.table("meta").bulkPut([
      { key: "pending", value: pending },
      { key: "currentUser", value: { _id: TEST_PRINCIPAL } },
    ]);
    legacy.close();
    const clear = IDBObjectStore.prototype.clear;
    const abort = spyOn(IDBObjectStore.prototype, "clear").mockImplementation(
      function (this: IDBObjectStore) {
        const request = clear.call(this);
        if (this.name === "sessions") this.transaction.abort();
        return request;
      },
    );
    try {
      const error = await _reopenForTests({ indexedDB, IDBKeyRange }).catch(
        (error) => error,
      );
      expect(error).toBeInstanceOf(Error);
    } finally {
      abort.mockRestore();
    }
    await legacy.open();
    expect(await legacy.table("meta").get("pending")).toEqual({
      key: "pending",
      value: pending,
    });
    legacy.close();
    await _reopenForTests({ indexedDB, IDBKeyRange });
    expect(await db.meta.get("pending")).toBeUndefined();
    expect(await db.pendingEntries.count()).toBe(0);
    expect(await db.meta.count()).toBe(0);
  } finally {
    legacy.close();
    db.close();
  }
});

test("a cache reset retains the owner and legacy unsent writes", async () => {
  const indexedDB = new IDBFactory();
  const legacy = new Dexie(db.name, { indexedDB, IDBKeyRange });
  legacy.version(116).stores({ ...WEB_COLLECTION_INDEXES, ...SYSTEM_TABLES });
  const key = "sessions:old:title";
  try {
    await legacy.table("dispatchOutbox").put({
      id: "old",
      action: "renameSession",
      accountId: TEST_PRINCIPAL,
      locks: [{ key, storeKey: "sessions", recordId: "old", field: "title" }],
    });
    await legacy.table("pendingEntries").put({ key, value: { type: "field" } });
    await legacy
      .table("sessions")
      .put({ _id: "old", title: "Optimistic edit" });
    await legacy
      .table("meta")
      .put({ key: "cacheOwner", value: { principal: TEST_PRINCIPAL } });
    legacy.close();

    await _reopenForTests({ indexedDB, IDBKeyRange });
    expect(db.verno).toBe(CACHE_SCHEMA_VERSION);
    const [stored] = await db.dispatchOutbox.toArray();
    expect(decodeOutboxRow(stored)).toMatchObject({
      id: "old",
      accountId: TEST_PRINCIPAL,
      locks: [{ key }],
    });
    expect(await db.pendingEntries.count()).toBe(0);
    expect(await db.table("sessions").count()).toBe(0);
    expect(await db.meta.get("cacheOwner")).toEqual({
      key: "cacheOwner",
      value: { principal: TEST_PRINCIPAL },
    });
  } finally {
    legacy.close();
    db.close();
  }
});

test("a second account purges pending locks left by a stale window after sign-out", async () => {
  await _reopenForTests({ indexedDB: new IDBFactory(), IDBKeyRange });
  try {
    await db.meta.put({ key: "currentUser", value: { _id: TEST_PRINCIPAL } });
    await loadCache(["pending"]);
    localStorage.removeItem(AUTH_JWT_STORAGE_KEY);
    authPrincipal.check();
    expect(await authPrincipal.resolve()).toBeNull();
    await loadCache(["pending"]);
    expect((await db.meta.get("cacheOwner"))?.value.principal).toBeNull();
    await db.pendingEntries.put({
      key: "docs:shared:title",
      accountId: TEST_PRINCIPAL,
      value: { type: "field", ts: Date.now(), value: "First account's edit" },
    });
    installSignedInPrincipal("userB");
    authPrincipal.check();
    expect(await authPrincipal.resolve()).toBe("userB");
    expect((await loadCache(["pending"]))?.pending).toBeUndefined();
    expect(await db.pendingEntries.count()).toBe(0);
    expect((await loadCache(["pending"]))?.pending).toBeUndefined();
  } finally {
    installSignedInPrincipal();
    authPrincipal.check();
    await loadCache(["pending"]);
    db.close();
  }
});
