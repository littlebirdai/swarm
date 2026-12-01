import { afterAll, afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { IDBObjectStore as FakeIdbObjectStore } from "fake-indexeddb";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { db } from "../db";
import { SQLITE_CACHE_SCHEMA_VERSION } from "../schema";
import { epochDirectory, SQLITE_EPOCH_STORAGE_KEY } from "./protocol";
import { authPrincipal } from "../../../lib/authPrincipal";
import { AUTH_JWT_STORAGE_KEY } from "../../__tests__/fixtures/fakeAuthToken";
import {
  metaPatches,
  observe,
  openOrigin,
  openWindow,
  raceTimeout,
  settle,
  signedInState,
  signIn,
  startClient,
  startClientWithSchema,
  step,
  waitFor,
  inWindow,
  type TraceOrigin,
} from "./__tests__/trace-harness";

const RECORDED = join(import.meta.dir, "__tests__", "cache-traces.json");
const recording = process.env.TRACE_RECORD === "1";
const recorded: Record<string, unknown> = recording
  ? {}
  : JSON.parse(readFileSync(RECORDED, "utf8"));
const observed: Record<string, unknown> = {};

let origin: TraceOrigin | null = null;

afterEach(async () => {
  await origin?.restore();
  origin = null;
});

afterAll(() => {
  if (recording)
    writeFileSync(RECORDED, `${JSON.stringify(observed, null, 2)}\n`);
});

function record(name: string, extra: Record<string, unknown> = {}) {
  const trace = {
    triples: origin!.triples,
    timeline: origin!.timeline,
    ...extra,
  };
  observed[name] = trace;
  if (!recording) expect(trace).toEqual(recorded[name] as typeof trace);
}

async function boot(client: {
  setHydrating(value: boolean): void;
  loadCache(keys?: readonly string[]): Promise<Record<string, any> | null>;
}) {
  client.setHydrating(true);
  const loaded = await client.loadCache(["currentUser", "threadUnread"]);
  client.setHydrating(false);
  return loaded;
}

const outboxEntry = (id: string, accountId: string) => ({
  id,
  action: "sendMessage",
  args: ["c1", "hello"],
  ts: 100,
  accountId,
});

test("cold boot, then warm boot in a new window", async () => {
  origin = await openOrigin();
  const w1 = await openWindow(origin);
  const c1 = await startClient(origin, w1);
  await step(origin, w1, "boot", () => boot(c1));
  await step(origin, w1, "flush", async () => {
    c1.writePatches(metaPatches(), signedInState("userA", 3));
    await c1.flushPersistence();
  });
  await step(origin, w1, "close", () => c1.close());
  const w2 = await openWindow(origin);
  const c2 = await startClient(origin, w2);
  let loaded: Record<string, any> | null = null;
  await step(origin, w2, "boot", async () => {
    loaded = await boot(c2);
  });
  record("cold-then-warm-boot", { warmLoaded: loaded });
});

test("account switch in one window, as the principal boundary drives it", async () => {
  origin = await openOrigin();
  const w1 = await openWindow(origin);
  const c1 = await startClient(origin, w1);
  await step(origin, w1, "boot", () => boot(c1));
  await step(origin, w1, "flush+outbox", async () => {
    c1.writePatches(metaPatches(), signedInState("userA", 1));
    await c1.enqueueDispatch(outboxEntry("o1", "userA"));
    await c1.flushPersistence();
  });
  await step(origin, w1, "signIn(userB)", () => signIn(origin!, "userB"));
  await step(origin, w1, "purge(keep=null)", () =>
    c1.purgeLocalCache({ reason: "left-account" }),
  );
  let loaded: Record<string, any> | null = null;
  await step(origin, w1, "boot", async () => {
    loaded = await boot(c1);
  });
  record("account-switch", { loadedAfterSwitch: loaded });
});

test("account switch without a purge: the boot alone detects the new principal", async () => {
  origin = await openOrigin();
  const w1 = await openWindow(origin);
  const c1 = await startClient(origin, w1);
  await step(origin, w1, "boot", () => boot(c1));
  await step(origin, w1, "flush", async () => {
    c1.writePatches(metaPatches(), signedInState("userA", 1));
    await c1.flushPersistence();
  });
  await step(origin, w1, "signIn(userB)", () => signIn(origin!, "userB"));
  let loaded: Record<string, any> | null = null;
  await step(origin, w1, "boot", async () => {
    loaded = await boot(c1);
  });
  record("account-switch-boot-only", { loadedAfterSwitch: loaded });
});

test("sign-out, then sign-in again", async () => {
  origin = await openOrigin();
  const w1 = await openWindow(origin);
  const c1 = await startClient(origin, w1);
  await step(origin, w1, "boot", () => boot(c1));
  await step(origin, w1, "flush+outbox", async () => {
    c1.writePatches(metaPatches(), signedInState("userA", 2));
    await c1.enqueueDispatch(outboxEntry("o1", "userA"));
    await c1.flushPersistence();
  });
  await step(origin, w1, "signOut", () => signIn(origin!, null));
  await step(origin, w1, "purge(keep=null)", () =>
    c1.purgeLocalCache({ reason: "left-account" }),
  );
  await step(origin, w1, "boot(signedOut)", () => boot(c1));
  await step(origin, w1, "signIn(userA)", () => signIn(origin!, "userA"));
  let loaded: Record<string, any> | null = null;
  await step(origin, w1, "boot", async () => {
    loaded = await boot(c1);
  });
  record("sign-out-sign-in", { loadedAfterSignIn: loaded });
});

test("same-account reset keeps the outbox and pending entries", async () => {
  origin = await openOrigin();
  const w1 = await openWindow(origin);
  const c1 = await startClient(origin, w1);
  await step(origin, w1, "boot", () => boot(c1));
  await step(origin, w1, "flush+outbox+pending", async () => {
    const state = {
      ...signedInState("userA", 4),
      pending: { "sessions:s1": { type: "include" } },
    };
    c1.writePatches(
      [
        ...metaPatches(),
        {
          op: "replace",
          path: ["pending", "sessions:s1"],
          value: { type: "include" },
        },
      ],
      state,
    );
    await c1.enqueueDispatch(outboxEntry("o1", "userA"));
    await c1.flushPersistence();
  });
  await step(origin, w1, "purge(keep=userA)", () =>
    c1.purgeLocalCache({ keepPendingInputFor: "userA", reason: "reset" }),
  );
  const after = await step(origin, w1, "boot", () => boot(c1));
  expect(after.idbOutbox).toBe(1);
  expect(after.idbPending).toBe(1);
  expect(after.sqliteOwner).toBe("-");
  record("same-account-purge");
});

test("two windows: the second becomes a peer of the first window's worker", async () => {
  origin = await openOrigin();
  const w1 = await openWindow(origin);
  const w2 = await openWindow(origin);
  const c1 = await startClient(origin, w1);
  const c2 = await startClient(origin, w2);
  await step(origin, w1, "boot", () => boot(c1));
  await step(origin, w1, "flush", async () => {
    c1.writePatches(metaPatches(), signedInState("userA", 5));
    await c1.flushPersistence();
  });
  let peerLoaded: Record<string, any> | null = null;
  await step(origin, w2, "boot", async () => {
    peerLoaded = await boot(c2);
  });
  await step(origin, w1, "close", () => c1.close());
  let afterHandoff: Record<string, any> | null = null;
  await step(origin, w2, "read", async () => {
    afterHandoff = await c2.loadCache(["threadUnread"]);
  });
  record("two-windows", { peerLoaded, afterHandoff });
});

test("a sibling purges for the same account: the other window follows the epoch", async () => {
  origin = await openOrigin();
  const w1 = await openWindow(origin);
  const w2 = await openWindow(origin);
  const c1 = await startClient(origin, w1);
  const c2 = await startClient(origin, w2);
  await step(origin, w1, "boot", () => boot(c1));
  await step(origin, w2, "boot", () => boot(c2));
  await step(origin, w1, "purge(keep=userA)", () =>
    c1.purgeLocalCache({ keepPendingInputFor: "userA", reason: "reset" }),
  );
  let siblingLoaded: Record<string, any> | null = null;
  await step(origin, w2, "read", async () => {
    siblingLoaded = await c2.loadCache(["threadUnread"]);
  });
  record("sibling-purge", { siblingLoaded });
});

test("OPFS missing: memory fallback, IndexedDB owner kept", async () => {
  origin = await openOrigin({ opfs: false });
  const w1 = await openWindow(origin);
  const c1 = await startClient(origin, w1);
  await step(origin, w1, "boot", () => boot(c1));
  let loaded: Record<string, any> | null = null;
  await step(origin, w1, "flush+read", async () => {
    c1.writePatches(metaPatches(), signedInState("userA", 6));
    await c1.flushPersistence();
    loaded = await c1.loadCache(["threadUnread"]);
  });
  record("opfs-missing", { loaded });
});

test("epoch write fails (localStorage quota): memory fallback", async () => {
  origin = await openOrigin();
  origin.storageFault = "quota-on-write";
  const w1 = await openWindow(origin);
  const c1 = await startClient(origin, w1);
  await step(origin, w1, "boot", () => boot(c1));
  record("epoch-write-fails");
});

test("localStorage throws on every access", async () => {
  origin = await openOrigin();
  const w1 = await openWindow(origin);
  const c1 = await startClient(origin, w1);
  await step(origin, w1, "boot", () => boot(c1));
  origin.storageFault = "throw-all";
  let failedMessages: readonly string[] | void;
  await step(origin, w1, "persistPendingMessages", () => {
    failedMessages = c1.persistPendingMessageChanges(
      {},
      { c1: [{ _id: "m1", _clientId: "m1", content: "hi" }] },
      "userA",
    );
  });
  expect(failedMessages!).toEqual(["m1"]);
  let purgeError = "none";
  await step(origin, w1, "purge(keep=userA)", async () => {
    try {
      await c1.purgeLocalCache({ keepPendingInputFor: "userA" });
    } catch (error) {
      purgeError = (error as Error).name;
    }
  });
  origin.storageFault = "none";
  record("local-storage-throws", {
    failedMessages: failedMessages!,
    purgeError,
  });
});

test("pending messages stay in the web v2 localStorage journal", async () => {
  origin = await openOrigin();
  const w1 = await openWindow(origin);
  const c1 = await startClient(origin, w1);
  await step(origin, w1, "boot", () => boot(c1));
  const journalKeys = () => {
    const keys: string[] = [];
    for (let i = 0; i < origin!.storage.length; i++) {
      const key = origin!.storage.key(i)!;
      if (key.startsWith("cast-pending-input"))
        keys.push(key.split(":").slice(0, 3).join(":"));
    }
    return keys.toSorted();
  };
  c1.persistPendingMessageChanges(
    {},
    { c1: [{ _id: "m1", _clientId: "m1", content: "hi" }] },
    "userA",
  );
  const synchronous = {
    localStorage: journalKeys(),
    idb: (await db.meta.where("key").startsWith("pendingInput:").count()) > 0,
  };
  await settle();
  const settled = {
    localStorage: journalKeys(),
    idb: (await db.meta.where("key").startsWith("pendingInput:").count()) > 0,
  };
  expect(synchronous).toEqual({
    localStorage: ["cast-pending-input:v2:userA"],
    idb: false,
  });
  expect(settled).toEqual(synchronous);
  record("pending-messages-homes", { synchronous, settled });
});

test("a failed flush commit rolls back and rotates the generation", async () => {
  origin = await openOrigin();
  const w1 = await openWindow(origin);
  const c1 = await startClient(origin, w1);
  await step(origin, w1, "boot", () => boot(c1));
  await step(origin, w1, "flush", async () => {
    c1.writePatches(metaPatches(), signedInState("userA", 1));
    await c1.flushPersistence();
  });
  const epoch = c1.currentEpoch()!;
  const file = join(
    origin.root,
    epochDirectory(epoch).slice(1),
    "cache.sqlite3",
  );
  const blocker = new Database(file);
  blocker.exec("BEGIN EXCLUSIVE");
  await step(origin, w1, "crashMidWrite", async () => {
    c1.writePatches(
      [...metaPatches(), { op: "replace", path: ["syncMeta"], value: null }],
      { ...signedInState("userA", 2), syncMeta: { cursor: 9 } },
    );
    await c1.flushPersistence();
  });
  blocker.exec("ROLLBACK");
  const g1 = new Database(file, { readonly: true });
  const g1Meta = Object.fromEntries(
    g1
      .query<{ key: string; value: string }, []>("SELECT key, value FROM meta")
      .all()
      .map((row) => [row.key, JSON.parse(row.value)]),
  );
  g1.close();
  blocker.close();
  record("crash-mid-flush", {
    g1ThreadUnread: g1Meta.threadUnread ?? null,
    g1SyncMeta: g1Meta.syncMeta ?? null,
  });
});

test("account purge finishes with another IndexedDB connection open", async () => {
  origin = await openOrigin();
  const w1 = await openWindow(origin);
  const c1 = await startClient(origin, w1);
  await step(origin, w1, "boot", () => boot(c1));
  await step(origin, w1, "outbox", () =>
    c1.enqueueDispatch(outboxEntry("o1", "userA")),
  );
  const holder = await new Promise<IDBDatabase>((resolve) => {
    const request = origin!.idb.open("codecast-durable-v1");
    request.onsuccess = () => resolve(request.result);
  });
  holder.onversionchange = () => {};
  let purgeOutcome: unknown = null;
  await step(origin, w1, "signOut+purge(blocked)", async () => {
    signIn(origin!, null);
    purgeOutcome = await raceTimeout(
      c1.purgeLocalCache({ reason: "left-account" }),
      300,
    );
  });
  holder.close();
  expect(purgeOutcome).not.toBe("timeout");
  await settle(20);
  const w2 = await openWindow(origin);
  signIn(origin, "userA");
  const c2 = await startClient(origin, w2);
  await step(origin, w2, "reload+boot", () => boot(c2));
  record("purge-blocked", { purgeOutcome: "complete" });
});

test("missing IndexedDB sends the cache to memory", async () => {
  origin = await openOrigin();
  const w1 = await openWindow(origin);
  const c1 = await startClient(origin, w1);
  const missing = {
    open: () => {
      throw new DOMException("IndexedDB disabled", "InvalidStateError");
    },
    deleteDatabase: () => {
      throw new DOMException("IndexedDB disabled", "InvalidStateError");
    },
    cmp: () => 0,
  };
  db.close({ disableAutoOpen: false });
  Object.assign((db as unknown as { _deps: object })._deps, {
    indexedDB: missing,
  });
  let outcome: unknown = null;
  await step(origin, w1, "boot(idbUnavailable)", async () => {
    outcome = await raceTimeout(
      boot(c1).then(
        (value) => ({ resolved: value }),
        (error: Error) => ({ rejected: error.name }),
      ),
      500,
    );
  });
  expect(c1.isMemoryFallback()).toBe(true);
  expect(c1.currentEpoch()).toBeNull();
  record("idb-unavailable", { outcome });
});

test("localStorage cleared in another window (storage event with a null key)", async () => {
  origin = await openOrigin();
  const w1 = await openWindow(origin);
  const c1 = await startClient(origin, w1);
  await step(origin, w1, "boot", () => boot(c1));
  const token = origin.storage.getItem(AUTH_JWT_STORAGE_KEY) ?? null;
  await step(origin, w1, "localStorageCleared(key=null)", async () => {
    origin!.active = null;
    origin!.storage.clear();
    if (token) origin!.storage.setItem(AUTH_JWT_STORAGE_KEY, token);
    authPrincipal.check();
  });
  let loaded: Record<string, any> | null = null;
  await step(origin, w1, "read", async () => {
    loaded = await c1.loadCache(["threadUnread"]);
  });
  record("local-storage-cleared", { loaded });
});

test("localStorage cleared, then another account boots with a new account epoch", async () => {
  origin = await openOrigin();
  const w1 = await openWindow(origin);
  const c1 = await startClient(origin, w1);
  await step(origin, w1, "boot", () => boot(c1));
  await step(origin, w1, "flush", async () => {
    c1.writePatches(metaPatches(), signedInState("userA", 8));
    await c1.flushPersistence();
  });
  const previous = c1.currentEpoch()!;
  await step(origin, w1, "close", () => c1.close());
  await step(origin, w1, "localStorageCleared(key=null)", () => {
    origin!.active = null;
    origin!.storage.clear();
    signIn(origin!, "userB");
  });
  const w2 = await openWindow(origin);
  const c2 = await startClient(origin, w2);
  let loaded: Record<string, any> | null = null;
  await step(origin, w2, "boot", async () => {
    loaded = await boot(c2);
  });
  expect(c2.currentEpoch()?.accountEpoch).toBeGreaterThan(
    previous.accountEpoch,
  );
  expect(loaded).toBeNull();
  record("local-storage-cleared-file-reuse", { loaded });
});

test("mixed schema versions: the older client yields to the newer schema", async () => {
  origin = await openOrigin();
  const older = await openWindow(origin);
  const newer = await openWindow(origin);
  const c1 = await startClient(origin, older);
  const newerSchema = SQLITE_CACHE_SCHEMA_VERSION + 1;
  const c2 = startClientWithSchema(origin, newer, newerSchema);
  await step(origin, older, `boot(v${SQLITE_CACHE_SCHEMA_VERSION})`, () =>
    boot(c1),
  );
  await step(origin, newer, `boot(v${newerSchema})`, () => boot(c2));
  await step(origin, older, `read(v${SQLITE_CACHE_SCHEMA_VERSION})`, () =>
    c1.loadCache(["threadUnread"]),
  );
  await step(origin, newer, `read(v${newerSchema})`, () =>
    c2.loadCache(["threadUnread"]),
  );
  expect(c1.isMemoryFallback()).toBe(true);
  expect(c2.holdsLock()).toBe(true);
  record("mixed-schema");
});

test("pagehide releases the lock after flushing", async () => {
  origin = await openOrigin();
  const w1 = await openWindow(origin);
  const c1 = await startClient(origin, w1);
  await step(origin, w1, "boot", () => boot(c1));
  let holdsLock = false;
  await step(origin, w1, "pagehide", async () => {
    c1.writePatches(metaPatches(), signedInState("userA", 9));
    w1.dispatchEvent(new Event("pagehide"));
    await settle(40);
    holdsLock = c1.holdsLock();
  });
  expect(holdsLock).toBe(false);
  expect((await observe(origin)).sqliteThreadUnread).toBe('{"count":9}');
  record("pagehide", { holdsLockAfterPagehide: holdsLock });
});

test("a batch with one row that cannot be encoded rolls back all rows", async () => {
  origin = await openOrigin();
  const w1 = await openWindow(origin);
  const c1 = await startClient(origin, w1);
  await step(origin, w1, "boot", () => boot(c1));
  const good = "a".repeat(32);
  const bad = "b".repeat(32);
  const firstEpoch = c1.currentEpoch()!;
  await step(origin, w1, "flush(one bad row)", async () => {
    c1.writePatches([{ op: "replace", path: ["sessions"], value: null }], {
      ...signedInState("userA", 1),
      sessions: {
        [good]: { _id: good, session_id: "good", updated_at: 1 },
        [bad]: { _id: bad, session_id: "bad", updated_at: 1, size: 1n },
      },
    });
    await c1.flushPersistence();
  });
  const reader = new Database(
    join(origin.root, epochDirectory(firstEpoch).slice(1), "cache.sqlite3"),
    { readonly: true },
  );
  const stored = reader
    .query<{ id: string }, []>(
      "SELECT id FROM collection_rows WHERE collection = 'sessions' ORDER BY id",
    )
    .all()
    .map((row) => row.id.slice(0, 1));
  reader.close();
  expect(stored).toEqual([]);
  record("partial-batch", { firstFileSessionRows: stored });
});

test("concurrent reset and sign-out leave a signed-out owner", async () => {
  origin = await openOrigin();
  const w1 = await openWindow(origin);
  const w2 = await openWindow(origin);
  const c1 = await startClient(origin, w1);
  const c2 = await startClient(origin, w2);
  await step(origin, w1, "boot", () => boot(c1));
  await step(origin, w2, "boot", () => boot(c2));
  await step(origin, w1, "reset+siblingSignOut(concurrent)", async () => {
    const reset = c1.purgeLocalCache({
      keepPendingInputFor: "userA",
      reason: "reset",
    });
    signIn(origin!, null);
    const signOut = inWindow(origin!, w2, () =>
      c2.purgeLocalCache({ reason: "left-account" }),
    );
    await Promise.all([reset, signOut]);
  });
  expect((await db.meta.get("cacheOwner"))?.value.principal).toBeNull();
  record("concurrent-purges");
});

test("pagehide during the first owner read", async () => {
  origin = await openOrigin();
  const w1 = await openWindow(origin);
  const c1 = await startClient(origin, w1);
  let holdsLock = false;
  await step(origin, w1, "boot+pagehide", async () => {
    const booting = boot(c1);
    w1.dispatchEvent(new Event("pagehide"));
    await booting;
    holdsLock = c1.holdsLock();
  });
  record("pagehide-during-boot", { holdsLockAfter: holdsLock });
});

test("a purge while the old worker drains", async () => {
  origin = await openOrigin();
  const w1 = await openWindow(origin);
  const c1 = await startClient(origin, w1);
  await step(origin, w1, "boot", () => boot(c1));
  const epoch = c1.currentEpoch()!;
  await step(origin, w1, "flush(held)", async () => {
    origin!.holdWorkerMessages(true);
    c1.writePatches(metaPatches(), signedInState("userA", 2));
    void c1.flushPersistence();
  });
  await step(origin, w1, "epochChanged(generation)", () => {
    origin!.active = null;
    origin!.storage.setItem(
      SQLITE_EPOCH_STORAGE_KEY,
      JSON.stringify({ ...epoch, generation: epoch.generation + 1 }),
    );
  });
  let drainAliveAfterPurge = false;
  await step(origin, w1, "reset", async () => {
    const purge = c1.purgeLocalCache({
      keepPendingInputFor: "userA",
      reason: "reset",
    });
    expect(await waitFor(() => origin!.draining(w1) === 0)).toBe(true);
    drainAliveAfterPurge = origin!.draining(w1) > 0;
    origin!.holdWorkerMessages(false);
    await purge;
  });
  record("purge-while-draining", { drainAliveAfterPurge });
});

test("disk full in the owner's file while a peer flushes", async () => {
  origin = await openOrigin();
  const w1 = await openWindow(origin);
  const w2 = await openWindow(origin);
  const c1 = await startClient(origin, w1);
  const c2 = await startClient(origin, w2);
  await step(origin, w1, "boot", () => boot(c1));
  await step(origin, w2, "boot", () => boot(c2));
  for (const open of origin.worker.databases)
    open.exec("PRAGMA max_page_count = 1");
  let peerFallback = false;
  await step(origin, w2, "peerFlush(diskFull)", async () => {
    c2.writePatches([{ op: "replace", path: ["sessions"], value: null }], {
      ...signedInState("userA", 1),
      sessions: {
        ["c".repeat(32)]: { _id: "c".repeat(32), note: "x".repeat(8000) },
      },
    });
    await c2.flushPersistence();
    peerFallback = c2.isMemoryFallback();
  });
  record("peer-disk-full", {
    peerFallback,
    ownerFallback: c1.isMemoryFallback(),
  });
});

test("an outbox write that IndexedDB rejects is retried on the next write", async () => {
  origin = await openOrigin();
  const w1 = await openWindow(origin);
  const c1 = await startClient(origin, w1);
  await step(origin, w1, "boot", () => boot(c1));
  const reject = () => {
    throw new DOMException(
      "The quota has been exceeded.",
      "QuotaExceededError",
    );
  };
  db.dispatchOutbox.hook("creating", reject);
  await step(origin, w1, "enqueue(quota)", async () => {
    expect(await c1.enqueueDispatch(outboxEntry("q1", "userA"))).toEqual({
      persisted: false,
    });
  });
  db.dispatchOutbox.hook("creating").unsubscribe(reject);
  await step(origin, w1, "laterWrite", async () => {
    await c1.enqueueDispatch(outboxEntry("q2", "userA"));
  });
  const ids = (await db.dispatchOutbox.toArray())
    .map((row) => row.id)
    .toSorted();
  expect(ids).toEqual(["q1", "q2"]);
  record("idb-quota", { outboxIds: ids });
});

test("a memory-only window retries an outbox write that IndexedDB rejects", async () => {
  origin = await openOrigin();
  origin.storageFault = "quota-on-write";
  const w1 = await openWindow(origin);
  const c1 = await startClient(origin, w1);
  await step(origin, w1, "boot(epochWriteFails)", () => boot(c1));
  origin.storageFault = "none";
  const reject = () => {
    throw new DOMException(
      "The quota has been exceeded.",
      "QuotaExceededError",
    );
  };
  db.dispatchOutbox.hook("creating", reject);
  await step(origin, w1, "memoryEnqueue(quota)", async () => {
    expect(await c1.enqueueDispatch(outboxEntry("q1", "userA"))).toEqual({
      persisted: false,
    });
  });
  db.dispatchOutbox.hook("creating").unsubscribe(reject);
  await step(origin, w1, "memoryLaterWrite", () =>
    c1.enqueueDispatch(outboxEntry("q2", "userA")),
  );
  const ids = (await db.dispatchOutbox.toArray())
    .map((row) => row.id)
    .toSorted();
  expect(ids).toEqual(["q1", "q2"]);
  record("memory-only-idb-quota", { outboxIds: ids });
});

test("a memory-only window clears its cache after a sibling's same-account reset", async () => {
  origin = await openOrigin();
  const w1 = await openWindow(origin);
  const w2 = await openWindow(origin);
  origin.storageFault = "quota-on-write";
  const c1 = await startClient(origin, w1);
  await step(origin, w1, "boot(epochWriteFails)", () => boot(c1));
  expect(c1.isMemoryFallback()).toBe(true);
  origin.storageFault = "none";
  const c2 = await startClient(origin, w2);
  await step(origin, w2, "boot", () => boot(c2));
  await step(origin, w1, "memoryWrite", async () => {
    c1.writePatches(metaPatches(), signedInState("userA", 7));
    await c1.flushPersistence();
  });
  await step(origin, w2, "reset", () =>
    c2.purgeLocalCache({ keepPendingInputFor: "userA", reason: "reset" }),
  );
  expect(await waitFor(() => !c1.isMemoryFallback())).toBe(true);
  let memoryLoaded: Record<string, any> | null = null;
  await step(origin, w1, "read", async () => {
    memoryLoaded = await c1.loadCache(["threadUnread"]);
  });
  expect(memoryLoaded).toBeNull();
  record("memory-only-sibling-reset", {
    memoryLoaded,
    triples: origin.triples.map((triple) =>
      triple.window === w1.name && triple.event === "read"
        ? { ...triple, from: "ready", to: "ready" }
        : triple,
    ),
  });
});

test("the token changes inside the owner read, after the owner record was read", async () => {
  origin = await openOrigin();
  const w1 = await openWindow(origin);
  const c1 = await startClient(origin, w1);
  let swapped = false;
  let loaded: Record<string, any> | null = null;
  await step(origin, w1, "boot(tokenSwappedInsideOwnerRead)", async () => {
    const originalGet = FakeIdbObjectStore.prototype.get;
    FakeIdbObjectStore.prototype.get = function (key) {
      const request = originalGet.call(this, key);
      if (this.name === "meta" && key === "cacheOwner" && !swapped) {
        request.addEventListener(
          "success",
          () => {
            swapped = true;
            signIn(origin!, "userB");
          },
          { once: true },
        );
      }
      return request;
    };
    try {
      loaded = await boot(c1);
    } finally {
      FakeIdbObjectStore.prototype.get = originalGet;
    }
  });
  let served: Record<string, any> | null = null;
  await step(origin, w1, "read", async () => {
    served = await c1.loadCache(["threadUnread"]);
  });
  expect(swapped).toBe(true);
  expect(c1.currentEpoch()?.principal).toBe("userB");
  expect(loaded).toBeNull();
  record("token-swap-in-owner-read", {
    swapped,
    epochPrincipal: c1.currentEpoch()?.principal,
    bootLoaded: loaded,
    served,
  });
});

test("IndexedDB open times out and boot enters memory fallback", async () => {
  origin = await openOrigin();
  const w1 = await openWindow(origin);
  const c1 = await startClient(origin, w1);
  const stalled = {
    open: () => ({}) as IDBOpenDBRequest,
    deleteDatabase: () => ({}) as IDBOpenDBRequest,
    databases: async () => [],
    cmp: () => 0,
  };
  db.close({ disableAutoOpen: false });
  Object.assign((db as unknown as { _deps: object })._deps, {
    indexedDB: stalled,
  });
  let outcome: unknown = null;
  await step(origin, w1, "boot(idbStalled)", async () => {
    outcome = await raceTimeout(boot(c1), 3500);
  });
  expect(outcome).toBeNull();
  expect(c1.isMemoryFallback()).toBe(true);
  record("idb-stalled", { outcome });
});
