import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
  spyOn,
} from "bun:test";
import { Database } from "bun:sqlite";
import type { Patch } from "mutative";
import {
  AUTH_JWT_STORAGE_KEY,
  issueFakeToken,
  mapStorage,
} from "../../__tests__/fixtures/fakeAuthToken";
import { MESSAGE_PAGE_SIZE, SESSION_CACHE_TTL_MS } from "../../cacheRetention";
import {
  HYDRATION_CRITICAL_READ_KEYS,
  HYDRATION_DEFERRED_KEYS,
} from "../../clientSyncRegistry";
import { createSqliteCache, type SqliteCacheStorage } from "./cache-storage";

const owner = "userA";
const id = "a".repeat(32);
const oldId = "b".repeat(32);
const row = { _id: id, updated_at: Date.now(), message_count: 1 };
const sessionState = { sessions: { [id]: row } };
const patch = (...path: string[]): Patch => ({
  op: "replace",
  path,
  value: null,
});
const writeSessions = (
  store: Pick<SqliteCacheStorage, "writePatches">,
  state = sessionState,
) => store.writePatches([patch("sessions")], state);
const setToken = (principal: string) =>
  localStorage.setItem(AUTH_JWT_STORAGE_KEY, issueFakeToken(principal));
const originalStorage = "localStorage" in globalThis;
if (!originalStorage) (globalThis as any).localStorage = mapStorage();
const originalToken = localStorage.getItem(AUTH_JWT_STORAGE_KEY);
setToken(owner);
const { readCacheEvents } = await import("../../cache-events");
const { noteSnapshotSync, _resetSnapshotLedger } =
  await import("../../idb-collection-diff");
const { authPrincipal } = await import("../../../lib/authPrincipal");
const signIn = (principal: string) => {
  setToken(principal);
  authPrincipal.check();
};
beforeEach(() => {
  signIn(owner);
  _resetSnapshotLedger();
});
afterAll(() => {
  if (originalToken === null) localStorage.removeItem(AUTH_JWT_STORAGE_KEY);
  else localStorage.setItem(AUTH_JWT_STORAGE_KEY, originalToken);
  if (!originalStorage) localStorage.clear();
});
describe("SQLite", () => {
  let sqlite: Database;
  let store: ReturnType<typeof createSqliteCache>;
  let syncWrites: () => Promise<void>;
  let setMeta: (key: string, value: unknown) => unknown;
  beforeEach(async () => {
    const db = new Database(":memory:");
    sqlite = db;
    store = createSqliteCache(db, authPrincipal);
    setMeta = (key, value) =>
      db
        .query("INSERT OR REPLACE INTO meta VALUES (?, ?)")
        .run(key, JSON.stringify(value));
    syncWrites = store.flushPersistence;
    await store.loadCache(["sessions"]);
  });
  afterEach(async () => {
    await store.purgeLocalCache();
    sqlite.close();
  });
  test("SQLite removes legacy team cursors from disk when loading scope records", async () => {
    await setMeta("synclog:v1:team:retired", {
      position: 7,
      v: 1,
      generationId: "g1",
    });
    await setMeta("synclog:v1:dir:kept", {
      position: 8,
      v: 1,
      generationId: "g1",
    });
    expect((await store.loadScopeRecords("g1"))?.cursors).toEqual({
      "dir:kept": { position: 8, v: 1, generationId: "g1" },
    });
    expect(
      sqlite.query("SELECT key FROM meta WHERE key LIKE 'synclog:v1:%'").all(),
    ).toEqual([{ key: "synclog:v1:dir:kept" }]);
  });

  test("a worker flush deletes only this window's marks and explicitly authorized server rows", async () => {
    const own = "window-a:tasks:" + id;
    const sibling = "window-b:tasks:" + oldId;
    const expired = "window-b:tasks:expired";
    const revoked = "window-a:tasks:revoked";
    const scope = "project:one";
    const mark = (_id: string, at = Date.now(), source = scope) => ({
      _id,
      at,
      scope: source,
      row: { _id: id },
      mark: "deleted",
    });
    await setMeta("scopeTombstones", {
      "project:lost": { teamId: "team", denyUntil: null },
    });
    store.flushBatch({
      patches: [patch("removedRows"), patch("tasks")],
      state: {
        removedRows: {
          [own]: mark(own, Date.now() - 8 * 86_400_000),
          [sibling]: mark(sibling),
          [expired]: mark(expired, Date.now() - 8 * 86_400_000),
          [revoked]: mark(revoked, Date.now(), "project:lost"),
        },
        tasks: { [id]: { _id: id, short_id: "ct-1", home_scope: scope } },
      },
    });
    expect(
      Object.keys(
        (
          await store.loadCache(["removedRows"], {
            removedRowsWindow: "window-a",
          })
        )?.removedRows ?? {},
      ),
    ).toEqual([own]);
    expect(
      sqlite
        .query(
          "SELECT id FROM collection_rows WHERE collection = 'removedRows' ORDER BY id",
        )
        .all(),
    ).toEqual([{ id: own }, { id: sibling }]);

    store.flushBatch({
      patches: [patch("removedRows"), patch("tasks", id)],
      state: { removedRows: {}, tasks: {} },
      removedRowsWindow: "window-a",
      authorizedDeletes: { tasks: [id] },
    });
    expect(
      await store.loadCache(["tasks", "removedRows"], {
        removedRowsWindow: "window-a",
      }),
    ).toBeNull();
    expect(
      Object.keys(
        (
          await store.loadCache(["removedRows"], {
            removedRowsWindow: "window-b",
          })
        )?.removedRows ?? {},
      ),
    ).toEqual([sibling]);
  });

  test("boot keeps live and focused sessions and drops expired sessions", async () => {
    const focus = "c".repeat(32);
    const expired = "d".repeat(32);
    const updated_at = Date.now() - SESSION_CACHE_TTL_MS - 60_000;
    await setMeta("liveInboxIdList", [oldId]);
    await setMeta("lastFocusedConversationId", focus);
    writeSessions(store, {
      sessions: {
        [id]: row,
        [oldId]: { ...row, _id: oldId, updated_at },
        [focus]: { ...row, _id: focus, updated_at },
        [expired]: { ...row, _id: expired, updated_at },
      },
    });
    await syncWrites();
    const cached = await store.loadCache(HYDRATION_CRITICAL_READ_KEYS);
    expect(Object.keys(cached?.sessions ?? {}).sort()).toEqual([
      id,
      oldId,
      focus,
    ]);
    await syncWrites();
    await setMeta("liveInboxIdList", [expired]);
    expect(
      (await store.loadCache(["sessions"]))?.sessions[expired],
    ).toBeUndefined();
    expect(
      (await store.loadCache(HYDRATION_DEFERRED_KEYS))?.sessions,
    ).toBeUndefined();
  });
  test("patches preserve an unheld row until a durable delete authorizes removal", async () => {
    writeSessions(store);
    await syncWrites();
    store.writePatches([{ op: "remove", path: ["sessions", id] }], {
      sessions: {},
    });
    await syncWrites();
    expect((await store.loadCache(["sessions"]))?.sessions[id]).toEqual(row);
    store.writePatches([{ op: "remove", path: ["sessions", id] }], {
      sessions: {},
      pending: { [`sessions:${id}`]: { type: "exclude" } },
    });
    await syncWrites();
    expect(await store.loadCache(["sessions"])).toBeNull();
  });
  test("cursor and updated liveness row commit in the same batch", async () => {
    writeSessions(store);
    await syncWrites();
    expect((await store.loadCache(["sessions"]))?.sessions[id]).toEqual(row);
    const next = { ...row, message_count: 2 };
    const syncMeta = { s: { cursor: 2 } };
    store.writePatches(
      [patch("syncMeta", "s"), patch("sessions", id, "message_count")],
      { sessions: { [id]: next }, syncMeta },
    );
    const before = await store.loadCache(["sessions", "syncMeta"]);
    if (before?.syncMeta) expect(before.sessions[id]).toEqual(next);
    await syncWrites();
    const after = await store.loadCache(["sessions", "syncMeta"]);
    expect(after?.syncMeta).toEqual(syncMeta);
    expect(after?.sessions[id]).toEqual(next);
  });
  test("transcript tail keeps order, duplicate IDs, cursor and navigator rows", async () => {
    const rows = Array.from({ length: MESSAGE_PAGE_SIZE + 1 }, (_, index) => ({
      _id: "message",
      timestamp: index + 1,
      content: String(index),
    }));
    const userMessages = [{ _id: "user-message" }];
    store.writeConversationUserMessages(id, userMessages);
    await syncWrites();
    expect(await store.loadConversationMessages(id)).toMatchObject({
      messages: [],
      userMessages,
    });
    store.writeConversationMessages(id, rows, { cursor: 41 });
    await syncWrites();
    expect(await store.loadConversationMessages(id)).toMatchObject({
      messages: rows.slice(1),
      pagination: { cursor: 41, hasMoreAbove: true },
    });
    const edited = { ...rows.at(-1), timestamp: 500, content: "updated" };
    const streamed = [...rows.slice(1, -1), edited];
    store.writeConversationMessages(id, streamed, {
      cursor: 42,
      hasMoreAbove: true,
    });
    await syncWrites();
    expect(await store.loadConversationMessages(id)).toEqual({
      messages: streamed,
      pagination: { cursor: 42, hasMoreAbove: true },
      latestTimestamp: 500,
      userMessages,
    });
  });
  test("purge during a write clears the old tail and permits the next epoch", async () => {
    const entered = Promise.withResolvers<Promise<void>>();
    const purge = () =>
      entered.resolve(store.purgeLocalCache({ keepPendingInputFor: owner }));
    sqlite.function("purge_in_write", () => {
      purge();
      return 1;
    });
    sqlite.exec(`CREATE TRIGGER overlap BEFORE INSERT ON message_rows
        BEGIN SELECT purge_in_write(); END`);
    store.writeConversationMessages(id, [{ _id: "old" }], { cursor: 1 });
    const writing = syncWrites().catch(() => {});
    try {
      await entered.promise;
      await writing;
    } finally {
      sqlite.exec("DROP TRIGGER overlap");
    }
    expect(await store.loadConversationMessages(id)).toBeNull();
    expect(
      sqlite
        .query<{ count: number }, []>(
          "SELECT count(*) AS count FROM message_rows",
        )
        .get()?.count,
    ).toBe(0);
    store.writeConversationMessages(id, [{ _id: "new" }], { cursor: 2 });
    await syncWrites();
    expect(await store.loadConversationMessages(id)).toMatchObject({
      messages: [{ _id: "new" }],
      pagination: { cursor: 2 },
    });
  });
  test("hydration blocks collection and transcript writes", async () => {
    store.setHydrating(true);
    try {
      writeSessions(store);
      store.writeConversationMessages(id, [{ _id: "hydrating" }], {});
      await syncWrites();
    } finally {
      store.setHydrating(false);
    }
    expect(await store.loadCache(["sessions"])).toBeNull();
    expect(await store.loadConversationMessages(id)).toBeNull();
  });
  test("an unparsable token withholds the cache until the account returns", async () => {
    writeSessions(store);
    await syncWrites();
    localStorage.setItem(AUTH_JWT_STORAGE_KEY, "unparsable");
    expect(await store.loadCache(["sessions"])).toBeNull();
    signIn(owner);
    expect(await store.loadCache(["sessions"])).toEqual(sessionState);
  });
  test("snapshot drops extend a row patch to the replaced collection", async () => {
    writeSessions(store);
    await syncWrites();
    noteSnapshotSync("sessions", [oldId], [id]);
    const next = { ...row, _id: oldId };
    store.writePatches([patch("sessions", oldId)], {
      sessions: { [oldId]: next },
    });
    await syncWrites();
    expect(await store.loadCache(["sessions"])).toEqual({
      sessions: { [oldId]: next },
    });
  });
  test("deferred boot removes expired and invalid rows from disk", async () => {
    store.writePatches([patch("taskComments")], {
      taskComments: {
        [id]: { _id: id, comments: [], _cachedAt: 1 },
        [oldId]: { _id: oldId, _cachedAt: Date.now() },
      },
    });
    await syncWrites();
    expect(
      (await store.loadCache(HYDRATION_DEFERRED_KEYS))?.taskComments,
    ).toBeUndefined();
    await syncWrites();
    expect(
      sqlite
        .query<{ count: number }, []>(
          "SELECT count(*) AS count FROM collection_rows WHERE collection = 'taskComments'",
        )
        .get()?.count,
    ).toBe(0);
  });
});

test("SQLite rolls back rows when their cursor write fails", async () => {
  using db = new Database(":memory:");
  const store = createSqliteCache(db, authPrincipal);
  store.writePatches([patch("sessions"), patch("syncMeta")], {
    ...sessionState,
    syncMeta: { cursor: 1 },
  });
  db.exec(`CREATE TRIGGER fail_cursor BEFORE INSERT ON meta
    WHEN new.key = 'syncMeta' BEGIN SELECT RAISE(ABORT, 'cursor failure'); END`);
  const later = (message_count: number) =>
    store.writePatches([patch("sessions", id), patch("syncMeta")], {
      sessions: { [id]: { ...row, message_count } },
      syncMeta: { cursor: message_count },
    });
  expect(() => later(2)).toThrow("cursor failure");
  expect(await store.loadCache(["sessions", "syncMeta"])).toEqual({
    ...sessionState,
    syncMeta: { cursor: 1 },
  });
  expect(readCacheEvents().at(-1)?.kind).toBe("write-failed");
  db.exec("DROP TRIGGER fail_cursor");
  later(3);
  expect(await store.loadCache(["sessions", "syncMeta"])).toMatchObject({
    sessions: { [id]: { message_count: 3 } },
    syncMeta: { cursor: 3 },
  });
  await store.flushPersistence();
  await store.purgeLocalCache({ keepPendingInputFor: owner });
  later(4);
  expect(await store.loadCache(["syncMeta"])).toEqual({
    syncMeta: { cursor: 4 },
  });
});

test("SQLite rolls back transcript rows on a pagination failure and keeps other writes live", async () => {
  using db = new Database(":memory:");
  const store = createSqliteCache(db, authPrincipal);
  store.writeConversationMessages(id, [{ _id: "first" }], { cursor: 1 });
  db.exec(`CREATE TRIGGER fail_pagination BEFORE UPDATE ON conversation_meta
    BEGIN SELECT RAISE(ABORT, 'pagination failure'); END`);
  expect(() =>
    store.writeConversationMessages(id, [{ _id: "second" }], { cursor: 2 }),
  ).toThrow("pagination failure");
  expect(await store.loadConversationMessages(id)).toMatchObject({
    messages: [{ _id: "first" }],
    pagination: { cursor: 1 },
  });
  expect(readCacheEvents().at(-1)?.kind).toBe("write-failed");
  store.writePatches([patch("sessions"), patch("syncMeta")], {
    ...sessionState,
    syncMeta: { cursor: 3 },
  });
  expect(await store.loadCache(["syncMeta"])).toEqual({
    syncMeta: { cursor: 3 },
  });
  db.exec("DROP TRIGGER fail_pagination");
  store.writeConversationMessages(id, [{ _id: "third" }], { cursor: 3 });
  expect(await store.loadConversationMessages(id)).toMatchObject({
    pagination: { cursor: 3 },
  });
});

test("SQLite read-only scope reads sessions and leaves disk unchanged", async () => {
  using db = new Database(":memory:");
  const writer = createSqliteCache(db, authPrincipal);
  writeSessions(writer, {
    sessions: {
      [id]: row,
      [oldId]: {
        ...row,
        _id: oldId,
        updated_at: Date.now() - SESSION_CACHE_TTL_MS - 1,
      },
    },
  });
  writer.writePatches([patch("currentUser")], { currentUser: { _id: owner } });
  const reader = createSqliteCache(db, authPrincipal, "read-only");
  expect(await reader.loadCache(["sessions"])).toEqual(sessionState);
  writeSessions(reader, { sessions: { [id]: { ...row, message_count: 2 } } });
  await reader.purgeLocalCache();
  expect(
    db.query("SELECT value FROM meta WHERE key = 'cacheOwner'").get(),
  ).toBeNull();
  expect(db.query("SELECT id FROM collection_rows ORDER BY id").all()).toEqual([
    { id },
    { id: oldId },
  ]);
  signIn("userB");
  expect(await reader.loadCache(["sessions"])).toBeNull();
  expect(db.query("SELECT id FROM collection_rows ORDER BY id").all()).toEqual([
    { id },
    { id: oldId },
  ]);
});

test("SQLite drops a read started before an epoch reset", async () => {
  using db = new Database(":memory:");
  const pending = Promise.withResolvers<string>();
  const store = createSqliteCache(db, {
    ...authPrincipal,
    resolve: () => pending.promise,
  });
  writeSessions(store);
  const stale = store.loadCache(["sessions"]);
  await store.purgeLocalCache({ keepPendingInputFor: owner });
  writeSessions(store, { sessions: { [id]: { ...row, message_count: 2 } } });
  pending.resolve(owner);
  expect(await stale).toBeNull();
  expect(
    (await store.loadCache(["sessions"]))?.sessions[id].message_count,
  ).toBe(2);
});

test("SQLite rejects an unknown schema version and keeps its rows", () => {
  using db = new Database(":memory:");
  const store = createSqliteCache(db, authPrincipal);
  writeSessions(store);
  expect(db.query("SELECT rowid FROM collection_rows").get()).toEqual({
    rowid: 1,
  });

  db.exec("PRAGMA user_version=2");
  expect(() => createSqliteCache(db, authPrincipal)).toThrow(
    "Unsupported SQLite cache version",
  );
  expect(db.query("SELECT id FROM collection_rows").all()).toEqual([{ id }]);
});

test("SQLite throttles pruning of transcript and navigator rows", async () => {
  using db = new Database(":memory:");
  const store = createSqliteCache(db, authPrincipal);
  store.writeConversationMessages(
    oldId,
    [{ _id: "old", timestamp: 1 }],
    undefined,
  );
  store.writeConversationUserMessages(oldId, [{ _id: "navigator" }]);
  const now = Date.now();
  const backdated = now - 31 * 24 * 60 * 60 * 1000;
  db.query("UPDATE conversation_meta SET touched_at = ? WHERE id = ?").run(
    backdated,
    oldId,
  );
  const recent = [{ _id: "recent", timestamp: 1 }];
  store.writeConversationMessages(id, recent, undefined);
  expect(await store.loadConversationMessages(oldId)).toMatchObject({
    userMessages: [{ _id: "navigator" }],
  });
  const clock = spyOn(Date, "now").mockReturnValue(now + 6 * 60 * 1000);
  try {
    store.writeConversationMessages(id, recent, undefined);
  } finally {
    clock.mockRestore();
  }
  expect(await store.loadConversationMessages(oldId)).toBeNull();
  expect(db.query("SELECT conversation_id FROM message_rows").all()).toEqual([
    { conversation_id: id },
  ]);
});

test("SQLite fences a writer that still belongs to the previous account", async () => {
  using db = new Database(":memory:");
  const store = createSqliteCache(db, authPrincipal);
  writeSessions(store);
  signIn("userB");
  expect(await store.loadCache(["sessions"])).toBeNull();
  writeSessions(store, { sessions: { [id]: { ...row, message_count: 2 } } });
  expect(db.query("SELECT value FROM collection_rows").get()).toEqual({
    value: JSON.stringify(row),
  });
});

test("SQLite drops a read across a sign-out and sign-in to the same account", async () => {
  using db = new Database(":memory:");
  const pending = Promise.withResolvers<string>();
  let epoch = 0;
  const store = createSqliteCache(db, {
    ...authPrincipal,
    epoch: () => epoch,
    resolve: () => pending.promise,
  });
  writeSessions(store);
  const stale = store.loadCache(["sessions"]);
  epoch += 2;
  pending.resolve(owner);
  expect(await stale).toBeNull();
  expect(await store.loadCache(["sessions"])).toEqual(sessionState);
});

test("SQLite boots only the requested keys and leaves pending locks in IndexedDB", async () => {
  using db = new Database(":memory:");
  const store = createSqliteCache(db, authPrincipal);
  const meta = { _id: id, timestamp: Date.now() };
  store.writePatches(
    [
      patch("sessions"),
      patch("mySends"),
      patch("pending"),
      patch("pendingMessages"),
      patch("queuedMessages"),
    ],
    {
      ...sessionState,
      mySends: { [id]: meta },
      pending: { lock: { type: "include" } },
      pendingMessages: { [id]: [{ _id: "pending" }] },
      queuedMessages: { [id]: [{ _id: "queued" }] },
    },
  );
  expect(await store.loadCache(HYDRATION_DEFERRED_KEYS)).toEqual({
    mySends: { [id]: meta },
  });
  expect(
    db
      .query(
        "SELECT key FROM meta WHERE key IN ('pending', 'pendingMessages', 'queuedMessages')",
      )
      .get(),
  ).toBeNull();
});

test("SQLite retries the same boot retention candidates after rollback and uses the saved live list", async () => {
  using db = new Database(":memory:");
  const store = createSqliteCache(db, authPrincipal);
  const rescued = "c".repeat(32);
  const newlyExpired = "d".repeat(32);
  const expired = Date.now() - SESSION_CACHE_TTL_MS - 1;
  const old = (key: string) => ({ _id: key, updated_at: expired });
  const kept = { [id]: row };
  store.writePatches([patch("conversations"), patch("liveInboxIdList")], {
    conversations: {
      ...kept,
      [oldId]: old(oldId),
      [rescued]: old(rescued),
      [newlyExpired]: old(newlyExpired),
    },
    liveInboxIdList: [newlyExpired],
  });
  expect((await store.loadCache(["conversations"]))?.conversations).toEqual({
    ...kept,
    [newlyExpired]: old(newlyExpired),
  });
  store.writePatches([patch("liveInboxIdList")], {
    liveInboxIdList: [rescued],
  });
  db.exec(`CREATE TRIGGER reject_retention BEFORE INSERT ON meta
    WHEN new.key = 'syncMeta' BEGIN SELECT RAISE(ABORT, 'retention error'); END`);
  expect(() =>
    store.writePatches([patch("conversations", id), patch("syncMeta")], {
      conversations: kept,
      syncMeta: { cursor: 1 },
    }),
  ).toThrow("retention error");
  expect(db.query("SELECT id FROM collection_rows").all()).toHaveLength(4);
  db.exec("DROP TRIGGER reject_retention");
  store.writePatches([patch("conversations", id)], { conversations: kept });
  expect(db.query("SELECT id FROM collection_rows ORDER BY id").all()).toEqual([
    { id },
    { id: rescued },
    { id: newlyExpired },
  ]);
});

test("SQLite treats null and undefined as absent in both patch forms", async () => {
  using db = new Database(":memory:");
  const store = createSqliteCache(db, authPrincipal);
  const pending = { [`sessions:${id}`]: { type: "exclude" } };
  for (const paths of [["sessions", id], ["sessions"]]) {
    for (const value of [null, undefined]) {
      writeSessions(store);
      store.writePatches([patch(...paths)], {
        sessions: { [id]: value },
        pending,
      });
      expect(await store.loadCache(["sessions"])).toBeNull();
    }
  }
});

test("SQLite retains snapshot delete authority after rollback", async () => {
  using db = new Database(":memory:");
  const store = createSqliteCache(db, authPrincipal);
  writeSessions(store);
  noteSnapshotSync("sessions", [], [id]);
  db.exec(`CREATE TRIGGER reject_snapshot BEFORE INSERT ON meta
    WHEN new.key = 'syncMeta' BEGIN SELECT RAISE(ABORT, 'snapshot error'); END`);
  expect(() =>
    store.writePatches([patch("sessions"), patch("syncMeta")], {
      sessions: {},
      syncMeta: { cursor: 1 },
    }),
  ).toThrow("snapshot error");
  expect(await store.loadCache(["sessions"])).toEqual(sessionState);
  db.exec("DROP TRIGGER reject_snapshot");
  store.writePatches([patch("sessions", oldId)], { sessions: {} });
  expect(await store.loadCache(["sessions"])).toBeNull();
});

test("SQLite normalized message comparison avoids rewriting an unchanged JSON row", async () => {
  using db = new Database(":memory:");
  const store = createSqliteCache(db, authPrincipal);
  store.writeConversationMessages(id, [{ _id: "first" }], { cursor: 1 });
  db.exec(`CREATE TRIGGER fail_rewrite BEFORE INSERT ON message_rows
    BEGIN SELECT RAISE(ABORT, 'unchanged message was rewritten'); END`);
  store.writeConversationMessages(id, [{ _id: "first", omitted: undefined }], {
    cursor: 2,
  });
  expect(await store.loadConversationMessages(id)).toMatchObject({
    messages: [{ _id: "first" }],
    pagination: { cursor: 2 },
  });
});

test("SQLite removes invalid rows by SQL id and ignores non-finite timestamps", async () => {
  using db = new Database(":memory:");
  const store = createSqliteCache(db, authPrincipal);
  writeSessions(store, {
    sessions: { [id]: { ...row, updated_at: Infinity } },
  });
  expect(db.query("SELECT timestamp FROM collection_rows").get()).toEqual({
    timestamp: null,
  });
  db.query(
    "INSERT INTO collection_rows VALUES ('taskComments', ?, NULL, ?)",
  ).run(oldId, JSON.stringify({ _id: id, _cachedAt: Date.now() }));
  expect(await store.loadCache(["taskComments"])).toBeNull();
  expect(
    db
      .query("SELECT id FROM collection_rows WHERE collection = 'taskComments'")
      .get(),
  ).toBeNull();
  store.writeConversationMessages(
    id,
    [
      { _id: "first", timestamp: Infinity },
      { _id: "second", timestamp: 2 },
    ],
    undefined,
  );
  expect(await store.loadConversationMessages(id)).toMatchObject({
    latestTimestamp: 2,
  });
});

test("SQLite state for another current user does not enter the cache", async () => {
  using db = new Database(":memory:");
  const store = createSqliteCache(db, authPrincipal);
  store.writePatches([patch("sessions"), patch("currentUser")], {
    ...sessionState,
    currentUser: { _id: "userB" },
  });
  expect(db.query("SELECT key FROM meta").all()).toEqual([]);
  expect(await store.loadCache(["sessions"])).toBeNull();
});

test.each(["direct", "worker flush"] as const)(
  "%s transcript deletion rolls back the tail when the metadata delete fails",
  async (path) => {
    const db = new Database(":memory:");
    try {
      const cache = createSqliteCache(db, authPrincipal);
      const message = { _id: "delete-test", timestamp: 1 };
      const pagination = { oldestLoadedTimestamp: 1, hasOlder: false };
      cache.writeConversationMessages(id, [message], pagination);
      cache.writeConversationUserMessages(id, [message]);
      db.exec(`CREATE TRIGGER prevent_metadata_delete
      BEFORE DELETE ON conversation_meta
      BEGIN SELECT RAISE(ABORT, 'metadata delete refused'); END;`);
      const remove = async () => {
        if (path === "direct") await cache.deleteConversationMessages([id]);
        else
          cache.flushBatch({
            conversations: [{ conversationId: id, deleteFirst: true }],
          });
      };
      await expect(remove()).rejects.toThrow("metadata delete refused");
      expect(await cache.loadConversationMessages(id)).toMatchObject({
        messages: [message],
        userMessages: [message],
      });
      db.exec("DROP TRIGGER prevent_metadata_delete");
      await remove();
      expect(await cache.loadConversationMessages(id)).toBeNull();
    } finally {
      db.close();
    }
  },
);
test("scope records back deltas only in the generation that committed the full set", async () => {
  using sqlite = new Database(":memory:");
  const store = createSqliteCache(sqlite, authPrincipal);
  const scope = "project:one";
  const current = () => true;
  const noProtection = new Set<string>();
  const seed = {
    scope,
    mode: "settle" as const,
    cursor: { position: 4, v: 1 },
    rows: [
      {
        collection: "tasks" as const,
        id: "held",
        row: { _id: "held", short_id: "ct-1" },
      },
    ],
  };
  store.writeScopeCommit(seed, "g1", noProtection, current);
  const next = {
    scope,
    mode: "delta" as const,
    cursor: { position: 5, v: 1 },
    rows: [{ collection: "tasks" as const, id: "held", row: null }],
  };
  expect(() =>
    store.writeScopeCommit(next, "g2", noProtection, current),
  ).toThrow("delta_refused");
  expect((await store.loadCache(["tasks"]))?.tasks).toEqual({
    held: { _id: "held", short_id: "ct-1" },
  });
  expect((await store.loadScopeRecords("g2"))?.cursors).toEqual({});
  expect((await store.loadScopeRecords("g1"))?.cursors[scope]).toEqual({
    position: 4,
    v: 1,
    generationId: "g1",
  });
  store.writeScopeCommit(next, "g1", new Set(["tasks:held"]), current);
  expect(
    (await store.loadScopeRecords("g1"))?.deferred["tasks:held"],
  ).toMatchObject({ scope, reason: "pruned" });
  expect((await store.loadCache(["tasks"]))?.tasks).toEqual({
    held: { _id: "held", short_id: "ct-1" },
  });
});

test("a memory fallback delete spends its authorization", async () => {
  const { createMemoryCacheFallback } = await import("./memory-fallback");
  const { noteAuthorizedDeletes, deleteAllowed } =
    await import("../../idb-collection-diff");
  const memory = createMemoryCacheFallback(authPrincipal);
  await memory.writePatches([patch("sessions", id)], sessionState);
  noteAuthorizedDeletes("sessions", [id]);
  await memory.writePatches([patch("sessions", id)], { sessions: {} });
  expect(
    (await memory.loadCache(["sessions"]))?.sessions?.[id],
  ).toBeUndefined();
  expect(deleteAllowed("sessions", id, {})).toBe(false);
});
