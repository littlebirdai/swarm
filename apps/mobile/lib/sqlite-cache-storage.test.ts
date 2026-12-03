import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { OutboxEntry } from "@platform/engine";
import { CACHE_SCHEMA_VERSION } from "@codecast/client-store/cache-schema-version";
import {
  CACHE_VERSION_KEY,
  PENDING_INPUT_PREFIX,
  createSqliteCacheStorage,
  type CachePrincipal,
} from "./sqlite-cache-storage";
import { pendingMessageWrites } from "@codecast/client-store/pending-message-journal";
import { withCacheEvictions } from "@codecast/client-store/cache-eviction";
import { migrateLegacyDatabases } from "./sqlite-migration";

const T1 = "j57abcdefghijklmnopqrstuvwxyz012";
const T2 = "j57abcdefghijklmnopqrstuvwxyz013";

function harness(
  principal: CachePrincipal | null = null,
  db = new Database(":memory:"),
) {
  let current = principal;
  const open = () =>
    createSqliteCacheStorage(db, {
      principalSource: () => (current ? () => current! : null),
      writeDelayMs: -1,
    });
  const cache = open();
  return {
    db,
    cache,
    storage: cache.cacheStorage,
    reopen: open,
    signIn(next: CachePrincipal | null) {
      current = next;
      cache.principalChanged();
    },
  };
}

const named = (principal: string): CachePrincipal => ({
  principal,
  tokenState: "named",
});

function write(
  storage: ReturnType<typeof harness>["storage"],
  state: Record<string, unknown>,
) {
  storage.writePatches(
    Object.keys(state).map((key) => ({
      op: "replace" as const,
      path: [key],
      value: state[key],
    })),
    state,
  );
}

function durableKeys(db: Database): string[] {
  return db
    .prepare<{ key: string }, []>("SELECT key FROM durable_meta ORDER BY key")
    .all()
    .map(({ key }) => key);
}

function outboxEntry(id: string, ts: number, accountId = "userA"): OutboxEntry {
  return {
    id,
    action: "renameTask",
    args: [id],
    patches: [],
    result: undefined,
    ts,
    accountId,
  };
}

describe("mobile sqlite cache storage", () => {
  test("a paint read takes only the live list's session rows", async () => {
    const { storage } = harness();
    const a = { _id: "a", title: "Alpha" };
    const b = { _id: "b", title: "Beta" };
    write(storage, { sessions: { a, b }, liveInboxIdList: ["a"] });
    await storage.flushPersistence();
    const paint = storage.loadPaintCacheSync!();
    expect(paint?.sessions).toEqual({ a });
    expect(paint?.liveInboxIdList).toEqual(["a"]);
  });

  test("a new connection reads back collections and meta values", async () => {
    const { storage, reopen } = harness();
    const task = { _id: T1, short_id: "ct-1", title: "Ship", updated_at: 5 };
    write(storage, { tasks: { [T1]: task }, clientState: { theme: "dark" } });
    await storage.flushPersistence();
    expect(
      await reopen().cacheStorage.loadCache(["tasks", "clientState"]),
    ).toEqual({ tasks: { [T1]: task }, clientState: { theme: "dark" } });
  });

  test("returns nothing when nothing is stored", async () => {
    expect(await harness().storage.loadCache(["tasks"])).toBeNull();
  });

  test("ignores writes while the store hydrates", async () => {
    const { storage } = harness();
    storage.setHydrating(true);
    write(storage, { tasks: { t1: { _id: "t1" } } });
    storage.setHydrating(false);
    await storage.flushPersistence();
    expect(await storage.loadCache(["tasks"])).toBeNull();
  });

  test("a store shrink keeps the row that left memory without an exclude", async () => {
    const { storage } = harness();
    write(storage, {
      tasks: {
        [T1]: { _id: T1, short_id: "ct-1" },
        [T2]: { _id: T2, short_id: "ct-2" },
      },
    });
    await storage.flushPersistence();
    write(storage, { tasks: { [T1]: { _id: T1, short_id: "ct-1" } } });
    await storage.flushPersistence();
    expect(Object.keys((await storage.loadCache(["tasks"]))!.tasks)).toEqual([
      T1,
      T2,
    ]);
  });

  test("a deferred write keeps a row evicted from memory on disk", async () => {
    const { db, storage } = harness();
    const kept = { _id: "local-kept", title: "kept" };
    const removed = { _id: "local-removed", title: "removed" };
    write(storage, { tasks: { [kept._id]: kept, [removed._id]: removed } });
    await storage.flushPersistence();
    withCacheEvictions([{ key: "tasks", id: kept._id, observed: kept }], () =>
      storage.writePatches([{ op: "remove", path: ["tasks", kept._id] }], {
        tasks: { [removed._id]: removed },
      }),
    );
    storage.writePatches([{ op: "remove", path: ["tasks", removed._id] }], {
      tasks: {},
    });
    await storage.flushPersistence();
    expect(
      db
        .prepare<{ id: string }, []>(
          "SELECT id FROM collection_rows WHERE collection = 'tasks'",
        )
        .all(),
    ).toEqual([{ id: kept._id }]);
  });

  test("keeps the pending map with its exclude tombstones", async () => {
    const { storage } = harness();
    const pending = { "tasks:t1": { type: "update", ts: Date.now() } };
    write(storage, { pending });
    await storage.flushPersistence();
    expect((await storage.loadCache(["pending"]))?.pending).toEqual(pending);
  });

  test("keeps a conversation tail and deletes it on request", async () => {
    const { storage } = harness();
    storage.writeConversationMessages("c1", [{ _id: "m1", timestamp: 7 }], {
      cursor: "p",
    });
    storage.writeConversationUserMessages("c1", [{ _id: "u1" }]);
    expect(await storage.loadConversationMessages("c1")).toEqual({
      messages: [{ _id: "m1", timestamp: 7 }],
      pagination: { cursor: "p" },
      latestTimestamp: 7,
      userMessages: [{ _id: "u1" }],
    });
    await storage.deleteConversationMessages(["c1"]);
    expect(await storage.loadConversationMessages("c1")).toBeNull();
  });

  test("keeps the split feeder's rows with their hashes and drops the ones that left", async () => {
    const { cache } = harness();
    cache.persistSplitRows(
      "inbox",
      [
        { id: "a", hash: "h1", row: { _id: "a" } },
        { id: "b", hash: "h2", row: { _id: "b" } },
      ],
      [],
    );
    cache.persistSplitRows("inbox", [], ["a"]);
    expect(await cache.loadSplitRows("inbox")).toEqual([
      { id: "b", hash: "h2", row: { _id: "b" } },
    ]);
  });
});

describe("mobile sqlite outbox through the cache storage", () => {
  test("loads only the signed-in account's entries in ts order", async () => {
    const { storage } = harness(named("userA"));
    storage.enqueueDispatch(outboxEntry("late", 20));
    storage.enqueueDispatch(outboxEntry("early", 10));
    storage.enqueueDispatch(outboxEntry("foreign", 5, "userB"));
    expect((await storage.loadOutbox()).map((entry) => entry.id)).toEqual([
      "early",
      "late",
    ]);
    await storage.removeDispatch("early");
    expect((await storage.loadOutbox()).map((entry) => entry.id)).toEqual([
      "late",
    ]);
  });

  test("an enqueue is on disk before it returns", () => {
    const { storage, reopen } = harness(named("userA"));
    storage.enqueueDispatch(outboxEntry("durable", 1));
    return expect(
      reopen()
        .cacheStorage.loadOutbox()
        .then((rows) => rows.map((row) => row.id)),
    ).resolves.toEqual(["durable"]);
  });

  test("a strict load fails while no account is signed in", async () => {
    const { storage } = harness({ principal: null, tokenState: "absent" });
    await expect(storage.loadOutboxStrict!()).rejects.toThrow("owner");
  });
});

describe("mobile pending input", () => {
  const input = {
    c: [
      {
        _id: "input",
        _clientId: "input",
        role: "user",
        content: "retain on restart",
        timestamp: Date.now(),
      },
    ],
  };

  test("is saved synchronously and read back only for its owner", async () => {
    const { db, storage, reopen } = harness();
    storage.persistPendingMessageChanges({}, input, "owner");
    expect(durableKeys(db)).toEqual([`${PENDING_INPUT_PREFIX}owner:input`]);
    const restarted = reopen().cacheStorage;
    expect(
      (
        await restarted.loadCache(["pendingMessages"], {
          currentUser: { _id: "owner" },
        })
      )?.pendingMessages,
    ).toEqual(input);
    expect(
      (
        await restarted.loadCache(["pendingMessages"], {
          currentUser: { _id: "other" },
        })
      )?.pendingMessages,
    ).toEqual({});
  });

  test("refuses to save without an owner", () => {
    expect(() =>
      harness().storage.persistPendingMessageChanges({}, input, undefined),
    ).toThrow("Sign in");
  });

  test("a journal batch carried from the legacy store is applied at load", async () => {
    const { db, storage } = harness();
    db.prepare("INSERT INTO durable_meta (key, value) VALUES (?, ?)").run(
      "cast-pending-input:v1:owner:1",
      JSON.stringify({
        ownerId: "owner",
        writes: pendingMessageWrites({}, input),
      }),
    );
    const loaded = await storage.loadCache(["pendingMessages"], {
      currentUser: { _id: "owner" },
    });
    expect(Object.keys(loaded?.pendingMessages ?? {})).toEqual(["c"]);
    expect(durableKeys(db)).toEqual([`${PENDING_INPUT_PREFIX}owner:input`]);
  });
});

describe("mobile cache ownership", () => {
  function owned(principal: CachePrincipal | null, owner = "userA") {
    const setup = harness(principal);
    write(setup.storage, {
      currentUser: { _id: owner },
      tasks: { [T1]: { _id: T1, short_id: "ct-1" } },
    });
    setup.cache.flushNow();
    setup.db
      .prepare("INSERT INTO durable_meta (key, value) VALUES (?, ?)")
      .run("notifCatchUp:userA", "42");
    setup.storage.persistPendingMessageChanges(
      {},
      { c: [{ _id: "m", _clientId: "m", timestamp: Date.now() }] },
      owner,
    );
    setup.storage.enqueueDispatch(outboxEntry("unsent", 1, owner));
    return setup;
  }

  test("serves the cache to the account that owns it", async () => {
    const { storage } = owned(named("userA"));
    expect((await storage.loadCache(["tasks"]))?.tasks).toEqual({
      [T1]: { _id: T1, short_id: "ct-1" },
    });
  });

  test("never serves another account's cache and deletes it, keeping durable state", async () => {
    const { db, storage, signIn } = owned(named("userA"));
    signIn(named("userB"));
    expect(await storage.loadCache(["tasks"])).toBeNull();
    expect(
      db.prepare("SELECT count(*) AS n FROM collection_rows").get(),
    ).toEqual({ n: 0 });
    expect(durableKeys(db)).toEqual(["notifCatchUp:userA"]);
    expect(
      db.prepare("SELECT id FROM outbox WHERE account_id = 'userA'").all(),
    ).toEqual([{ id: "unsent" }]);
  });

  test("deletes the cache when no account is signed in", async () => {
    const { db, storage, signIn } = owned(named("userA"));
    signIn({ principal: null, tokenState: "absent" });
    expect(await storage.loadCache(["tasks"])).toBeNull();
    expect(
      db.prepare("SELECT count(*) AS n FROM collection_rows").get(),
    ).toEqual({ n: 0 });
  });

  test("keeps the cache but serves nothing while the token cannot be read", async () => {
    const { db, storage, signIn } = owned(named("userA"));
    signIn({ principal: null, tokenState: "unreadable" });
    expect(await storage.loadCache(["tasks"])).toBeNull();
    expect(storage.loadPaintCacheSync!()).toBeNull();
    expect(
      db.prepare("SELECT count(*) AS n FROM collection_rows").get(),
    ).toEqual({ n: 1 });
  });

  test("a purge keeps the named account's own pending input", async () => {
    const { db, storage } = owned(named("userA"));
    storage.persistPendingMessageChanges(
      {},
      { d: [{ _id: "x", _clientId: "x", timestamp: Date.now() }] },
      "userB",
    );
    await storage.purgeLocalCache({ keepPendingInputFor: "userA" });
    expect(durableKeys(db)).toEqual([
      "notifCatchUp:userA",
      `${PENDING_INPUT_PREFIX}userA:m`,
    ]);
  });

  test("a schema change clears the cache tables but keeps the owner and the outbox", () => {
    const { db, reopen } = owned(named("userA"));
    db.prepare("UPDATE meta SET value = ? WHERE key = ?").run(
      JSON.stringify(String(CACHE_SCHEMA_VERSION - 1)),
      CACHE_VERSION_KEY,
    );
    reopen();
    expect(db.prepare("SELECT key FROM meta ORDER BY key").all()).toEqual([
      { key: CACHE_VERSION_KEY },
      { key: "currentUser" },
    ]);
    expect(db.prepare("SELECT id FROM outbox").all()).toEqual([
      { id: "unsent" },
    ]);
    expect(durableKeys(db)).toContain("notifCatchUp:userA");
  });
});

describe("the first boot after the legacy store", () => {
  test("paints the migrated rows synchronously", () => {
    const legacy = new Database(":memory:");
    legacy.exec("CREATE TABLE storage (key TEXT PRIMARY KEY, value TEXT)");
    const put = legacy.prepare(
      "INSERT INTO storage (key, value) VALUES (?, ?)",
    );
    put.run("meta:cacheSchemaVersion", String(CACHE_SCHEMA_VERSION));
    put.run("meta:currentUser", JSON.stringify({ _id: "userA" }));
    put.run("meta:liveInboxIdList", JSON.stringify(["s1"]));
    put.run("col:sessions:s1", JSON.stringify({ _id: "s1", title: "Kept" }));
    const db = new Database(":memory:");
    expect(
      migrateLegacyDatabases(db, { kv: [legacy], outbox: [] }),
    ).toMatchObject({ status: "migrated" });
    const { storage } = harness(named("userA"), db);
    expect(storage.loadPaintCacheSync!()?.sessions).toEqual({
      s1: { _id: "s1", title: "Kept" },
    });
  });
});
