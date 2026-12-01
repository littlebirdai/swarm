import { applyWarmSpareRole } from "../../lib/windowRole";
import { replaceGlobals } from "../../test-helpers/globals";
import "fake-indexeddb/auto";
import {
  installSignedInPrincipal,
  TEST_PRINCIPAL,
} from "./fixtures/signedInPrincipal";
import { authPrincipal } from "../../lib/authPrincipal";
import { AUTH_JWT_STORAGE_KEY, issueFakeToken } from "./fixtures/fakeAuthToken";
import { durableAuthStorage } from "../../lib/durableAuthStorage";
import { cacheStorage } from "../idb-cache";
import { expect, test } from "bun:test";
import Dexie from "dexie";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { db, _reopenForTests } from "../persistence/db";
import { decodeOutboxRow, encodeOutboxRow } from "../persistence/outbox-row";
import { SYSTEM_TABLES } from "../persistence/schema";

test("the journal uses codecast-durable-v1 at fixed version 2 and deletes legacy codecast-store once without writing meta", async () => {
  const indexedDB = new IDBFactory();
  const legacy = new Dexie("codecast-store", { indexedDB, IDBKeyRange });
  legacy.version(115).stores({ ...SYSTEM_TABLES, sessions: "_id" });
  const deleteCalls: string[] = [];
  const origDelete = indexedDB.deleteDatabase.bind(indexedDB);
  indexedDB.deleteDatabase = ((name: string) => {
    deleteCalls.push(name);
    return origDelete(name);
  }) as typeof indexedDB.deleteDatabase;
  try {
    await legacy
      .table("meta")
      .put({ key: "currentUser", value: { _id: TEST_PRINCIPAL } });
    await legacy.table("sessions").put({ _id: "old-session" });
    legacy.close();

    await _reopenForTests({ indexedDB, IDBKeyRange });
    expect(db.name).toBe("codecast-durable-v1");
    expect(db.verno).toBe(2);
    expect(db.tables.map((table) => table.name).sort()).toEqual(
      Object.keys(SYSTEM_TABLES).sort(),
    );
    for (const table of db.tables) expect(await table.count()).toBe(0);
    const dbs = await indexedDB.databases();
    expect(dbs.some((entry) => entry.name === "codecast-store")).toBe(false);
    expect(deleteCalls).toEqual(["codecast-store"]);

    await _reopenForTests({ indexedDB, IDBKeyRange });
    expect(deleteCalls).toEqual(["codecast-store"]);
    expect(await db.meta.count()).toBe(0);
  } finally {
    legacy.close();
    db.close();
  }
});

test("the journal resets older unpacked rows before opening and retains new rows on reopen", async () => {
  const indexedDB = new IDBFactory();
  const old = new Dexie("codecast-durable-v1", { indexedDB, IDBKeyRange });
  old.version(1).stores(SYSTEM_TABLES);
  const key = "sessions:old:title";
  const lock = {
    key,
    storeKey: "sessions",
    recordId: "old",
    field: "title",
    ts: 1,
    value: "New title",
    prior: "Old title",
    hadPrior: true,
  };
  const packedKey = "sessions:kept:title";
  const kept = {
    id: "packed",
    action: "renameSession",
    args: [],
    patches: null,
    result: null,
    ts: 1,
    accountId: TEST_PRINCIPAL,
    locks: [{ ...lock, key: packedKey, recordId: "kept" }],
  };
  const lockless = {
    ...kept,
    id: "lockless",
    action: "sendMessage",
    locks: undefined,
  };
  const packed = encodeOutboxRow(kept);
  const owner = {
    key: "cacheOwner",
    value: { principal: TEST_PRINCIPAL, accountEpoch: 1 },
  };
  const pending = (key: string) => ({
    key,
    accountId: TEST_PRINCIPAL,
    value: { type: "field" },
  });
  try {
    await old
      .table("dispatchOutbox")
      .bulkPut([
        { ...kept, id: "old", locks: [lock], pendingKeys: [packedKey] },
        packed,
        encodeOutboxRow(lockless),
      ]);
    await old
      .table("pendingEntries")
      .bulkPut([pending(key), pending(packedKey)]);
    await old.table("meta").put(owner);
    old.close();

    await _reopenForTests({ indexedDB, IDBKeyRange });
    expect(await db.dispatchOutbox.get("old")).toBeUndefined();
    expect(await db.pendingEntries.toArray()).toEqual([pending(packedKey)]);
    expect(await db.meta.get("cacheOwner")).toEqual(owner);
    expect((await db.dispatchOutbox.toArray()).map(decodeOutboxRow)).toEqual([
      encodeOutboxRow(lockless),
      kept,
    ]);

    await _reopenForTests({ indexedDB, IDBKeyRange });
    expect(await db.dispatchOutbox.get(kept.id)).toEqual(packed);
    expect(await db.dispatchOutbox.get(lockless.id)).toEqual(
      encodeOutboxRow(lockless),
    );
  } finally {
    old.close();
    db.close();
  }
});

test("concurrent boots serialize legacy store deletion under a cross-window lock", async () => {
  const indexedDB = new IDBFactory();
  const legacy = new Dexie("codecast-store", { indexedDB, IDBKeyRange });
  legacy.version(115).stores({ ...SYSTEM_TABLES, sessions: "_id" });
  const deleteCalls: string[] = [];
  const origDelete = indexedDB.deleteDatabase.bind(indexedDB);
  indexedDB.deleteDatabase = ((name: string) => {
    deleteCalls.push(name);
    return origDelete(name);
  }) as typeof indexedDB.deleteDatabase;

  const lockNames: string[] = [];
  let lockChain = Promise.resolve();
  const locks = {
    request<T>(
      name: string,
      _options: { mode: "exclusive" },
      cb: () => Promise<T> | T,
    ): Promise<T> {
      lockNames.push(name);
      const next = lockChain.then(() => cb());
      lockChain = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
  };

  try {
    await _reopenForTests({ indexedDB, IDBKeyRange });
    await legacy.table("sessions").put({ _id: "old" });
    legacy.close();
    deleteCalls.length = 0;

    await Promise.all([
      db.deleteLegacyStoreOnce(indexedDB, locks),
      db.deleteLegacyStoreOnce(indexedDB, locks),
    ]);
    expect(lockNames).toEqual([
      "codecast-durable-v1:legacy-store-delete",
      "codecast-durable-v1:legacy-store-delete",
    ]);
    expect(deleteCalls).toEqual(["codecast-store"]);
    expect(await db.meta.count()).toBe(0);
  } finally {
    legacy.close();
    db.close();
  }
});

test("a second account purges pending locks left by a stale window after sign-out", async () => {
  await _reopenForTests({ indexedDB: new IDBFactory(), IDBKeyRange });
  try {
    const waitForOwner = async (principal: string | null) => {
      const deadline = Date.now() + 1000;
      while (Date.now() < deadline) {
        const row = await db.meta.get("cacheOwner");
        if (row?.value.principal === principal) return;
        await Bun.sleep(5);
      }
      throw new Error(`Owner did not become ${principal}`);
    };
    await cacheStorage.loadCache(["pending"]);
    await waitForOwner(TEST_PRINCIPAL);
    durableAuthStorage.removeItem(AUTH_JWT_STORAGE_KEY);
    await waitForOwner(null);
    expect(await authPrincipal.resolve()).toBeNull();
    await db.pendingEntries.put({
      key: "docs:shared:title",
      accountId: TEST_PRINCIPAL,
      value: { type: "field", ts: Date.now(), value: "First account's edit" },
    });
    durableAuthStorage.setItem(AUTH_JWT_STORAGE_KEY, issueFakeToken("userB"));
    await waitForOwner("userB");
    expect(await authPrincipal.resolve()).toBe("userB");
    expect(
      (await cacheStorage.loadCache(["pending"]))?.pending,
    ).toBeUndefined();
    expect(await db.pendingEntries.count()).toBe(0);
    expect(
      (await cacheStorage.loadCache(["pending"]))?.pending,
    ).toBeUndefined();
  } finally {
    installSignedInPrincipal();
    authPrincipal.check();
    await cacheStorage.loadCache(["pending"]);
    db.close();
  }
});

test("a claimed warm spare removes the retired cache even while its preload flag is set", async () => {
  const indexedDB = new IDBFactory();
  const window = Object.assign(new EventTarget(), {
    __CODECAST_ELECTRON__: { isWarmSpare: true },
  });
  const restore = replaceGlobals({ window });
  const legacy = new Dexie("codecast-store", { indexedDB, IDBKeyRange });
  legacy.version(115).stores({ sessions: "_id" });
  try {
    await legacy.table("sessions").put({ _id: "legacy" });
    legacy.close();
    await _reopenForTests({ indexedDB, IDBKeyRange });
    expect((await indexedDB.databases()).map(({ name }) => name)).toContain(
      "codecast-store",
    );

    const deleted = Promise.withResolvers<void>();
    const deleteDatabase = indexedDB.deleteDatabase.bind(indexedDB);
    indexedDB.deleteDatabase = (name) => {
      const request = deleteDatabase(name);
      if (name === "codecast-store")
        request.addEventListener("success", () => deleted.resolve());
      return request;
    };
    applyWarmSpareRole(false);
    db.close();
    await db.open();
    await deleted.promise;
    expect((await indexedDB.databases()).map(({ name }) => name)).not.toContain(
      "codecast-store",
    );
  } finally {
    legacy.close();
    db.close();
    restore();
  }
});
