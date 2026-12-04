import "../../../test-helpers/store-persistence";
import { expect } from "bun:test";
import "fake-indexeddb/auto";
import {
  AUTH_JWT_STORAGE_KEY,
  issueFakeToken,
  mapStorage,
} from "./fakeAuthToken";

const scenario = process.env.SCENARIO;
const local = mapStorage();
Object.assign(globalThis, { localStorage: local, window: new EventTarget() });

const signedOut = ["signed-out", "durable-token", "durable-read-fails"];
if (!signedOut.includes(scenario ?? ""))
  local.setItem(
    AUTH_JWT_STORAGE_KEY,
    scenario === "unparsable-token" ? "not.a.jwt" : issueFakeToken("userA"),
  );

if (scenario === "durable-read-fails") {
  const open = indexedDB.open.bind(indexedDB);
  indexedDB.open = (name, version) => {
    if (name === "codecast-auth") throw new Error("IndexedDB open failed");
    return open(name, version);
  };
}

const { authPrincipal } = await import("../../../lib/authPrincipal");
const { db } = await import("../../persistence/db");
const { cacheStorage } = await import("../../idb-cache");
const key = "sessions:fixture";
const pending = { type: "include", ts: Date.now() };
const owner =
  scenario === "foreign-owner" || scenario === "caller-a-disk-b"
    ? "userB"
    : "userA";
const seedsOwner = scenario !== "fresh" && scenario !== "ownerless";
const entry = {
  id: "seed",
  action: "patchConversation",
  args: [],
  ts: 1,
  accountId: owner,
};

if (seedsOwner)
  await db.meta.put({
    key: "cacheOwner",
    value: { principal: owner, accountEpoch: 4 },
  });
if (scenario !== "fresh") {
  await db.pendingEntries.put({
    key,
    accountId: scenario === "ownerless" ? "" : owner,
    value: pending,
  });
  await db.dispatchOutbox.put(entry);
}
if (scenario === "durable-token") {
  const open = indexedDB.open("codecast-auth", 1);
  await new Promise<void>((resolve, reject) => {
    open.onupgradeneeded = () => open.result.createObjectStore("tokens");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction("tokens", "readwrite");
      tx.objectStore("tokens").put(
        issueFakeToken("userA"),
        AUTH_JWT_STORAGE_KEY,
      );
      tx.oncomplete = () => {
        open.result.close();
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    };
  });
}
if (scenario === "caller-a-disk-b")
  cacheStorage.persistPendingMessageChanges(
    {},
    {
      c1: [
        {
          _id: "m1",
          role: "user",
          content: "typed but unsent",
          timestamp: Date.now(),
        },
      ],
    },
    "userA",
  );

const readOwner = async () => (await db.meta.get("cacheOwner"))?.value;
const load = () => cacheStorage.loadCache(["pending", "pendingMessages"]);
let restoreReads: (() => void) | undefined;
if (scenario === "owner-read-fails") {
  const get = IDBObjectStore.prototype.get;
  IDBObjectStore.prototype.get = function (requested) {
    if (this.name === "meta" && requested === "cacheOwner")
      throw new DOMException("simulated read failure", "UnknownError");
    return get.call(this, requested);
  };
  restoreReads = () => {
    IDBObjectStore.prototype.get = get;
  };
}

const hydrated = await load();
restoreReads?.();
switch (scenario) {
  case "fresh":
    expect(hydrated).toBeNull();
    expect(await readOwner()).toEqual({ principal: "userA", accountEpoch: 1 });
    await cacheStorage.writePatches(
      [{ op: "replace", path: ["pending", key], value: pending }],
      { pending: { [key]: pending } },
    );
    await cacheStorage.flushPersistence();
    expect((await load())?.pending).toEqual({ [key]: pending });
    break;
  case "known-owner":
  case "durable-token":
    expect(hydrated?.pending).toEqual({ [key]: pending });
    expect(await cacheStorage.loadOutbox()).toEqual([entry]);
    expect(await readOwner()).toEqual({ principal: "userA", accountEpoch: 4 });
    break;
  case "ownerless":
  case "foreign-owner":
  case "caller-a-disk-b":
    expect(hydrated?.pending).toBeUndefined();
    if (scenario === "caller-a-disk-b")
      expect(hydrated?.pendingMessages.c1[0].content).toBe("typed but unsent");
    expect(await readOwner()).toMatchObject({ principal: "userA" });
    expect(await db.pendingEntries.count()).toBe(0);
    expect(await cacheStorage.loadOutbox()).toEqual(
      scenario === "ownerless" ? [entry] : [],
    );
    break;
  case "signed-out":
  case "unparsable-token":
  case "durable-read-fails":
  case "owner-read-fails":
    expect(hydrated).toBeNull();
    expect(await readOwner()).toEqual({ principal: "userA", accountEpoch: 4 });
    expect(await db.pendingEntries.count()).toBe(1);
    expect(await db.dispatchOutbox.count()).toBe(1);
    break;
  case "write-guard-race":
    expect(hydrated?.pending).toEqual({ [key]: pending });
    local.setItem(AUTH_JWT_STORAGE_KEY, issueFakeToken("userB"));
    expect(authPrincipal.current()).toBe("userB");
    await cacheStorage.writePatches(
      [{ op: "replace", path: ["pending", key], value: null }],
      { pending: {} },
    );
    expect((await db.pendingEntries.get(key))?.value).toEqual(pending);
    break;
  default:
    throw new Error(`Unknown scenario ${scenario}`);
}

db.close();
console.log(`${scenario} verified`);
process.exit(0);
