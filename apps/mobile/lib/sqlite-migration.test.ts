import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { SqliteDriver } from "@platform/engine/sqlite";
import { messageStorage } from "@codecast/persistence/sqlite/messages";
import { clearCacheTables } from "@codecast/persistence/sqlite/schema";
import { prepareMobileCache } from "./sqlite-cache";
import { createSqliteCatchUpStorage } from "./sqlite-catch-up-storage";
import {
  LEGACY_MIGRATION_KEY,
  migrateLegacyStorage,
  sqliteLegacyKvSource,
  sqliteLegacyOutboxSource,
  type LegacySources,
} from "./sqlite-migration";
import { createSqliteOutbox } from "./sqlite-outbox";

const OWNER = "user_a";

function entry(id: string, ts: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    action: "dispatchChatSend",
    args: ["conv", { text: `unsent ${id}` }, id],
    patches: [],
    ts,
    accountId: OWNER,
    ...extra,
  };
}

function legacyKv(entries: Record<string, string | null>): Database {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE storage (key TEXT PRIMARY KEY NOT NULL, value TEXT);");
  const put = db.prepare("INSERT INTO storage VALUES (?, ?)");
  for (const [key, value] of Object.entries(entries)) put.run(key, value);
  return db;
}

function legacyDispatch(rows: Array<[string, string, string, number]>) {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE mobile_dispatch_outbox (
      principal_id TEXT NOT NULL,
      id TEXT NOT NULL,
      entry_json TEXT NOT NULL,
      ts INTEGER NOT NULL,
      PRIMARY KEY (principal_id, id)
    );
  `);
  const put = db.prepare(
    "INSERT INTO mobile_dispatch_outbox VALUES (?, ?, ?, ?)",
  );
  for (const row of rows) put.run(...row);
  return db;
}

const sendJson = JSON.stringify(entry("send-1", 10));
const editJson = JSON.stringify(
  entry("edit-1", 20, { action: "dispatchChatEdit", args: ["m1"] }),
);
const kvOutboxEntry = entry("kv-1", 15, { accountId: undefined });

function sources(): LegacySources {
  return {
    outbox: [
      sqliteLegacyOutboxSource(
        legacyDispatch([
          [OWNER, "send-1", sendJson, 10],
          [OWNER, "edit-1", editJson, 20],
          [OWNER, "broken", "{not json", 30],
        ]),
      ),
    ],
    kv: [
      sqliteLegacyKvSource(
        legacyKv({
          "meta:currentUser": JSON.stringify({ _id: OWNER }),
          "meta:theme": JSON.stringify("dark"),
          "meta:broken": "{",
          "col:tasks:t1": JSON.stringify({ _id: "t1", title: "kept" }),
          "col:tasks:t2": "not json",
          "col:docs": JSON.stringify({ d1: { _id: "d1", title: "blob" } }),
          "meta:conversations:c1": JSON.stringify({ _id: "c1", title: "c" }),
          "convmsg:c1": JSON.stringify({
            messages: [{ _id: "m1", timestamp: 5, content: "hello" }],
            pagination: { cursor: "p1" },
            latestTimestamp: 5,
          }),
          "convusermsg:c1": JSON.stringify([{ _id: "u1", content: "mine" }]),
          "convmsg:c2": "garbage",
          "pendingInput:v1:user_a:p1": JSON.stringify({ id: "p1" }),
          "notifCatchUp:host:user_a": JSON.stringify({ seq: 7 }),
          "split:v1:inbox:s1": "hash\n{}",
          dispatchOutbox: JSON.stringify([kvOutboxEntry, { id: 1 }]),
        }),
      ),
    ],
  };
}

function outboxRows(db: SqliteDriver) {
  return db
    .prepare<{ account_id: string; id: string; value: string }>(
      "SELECT account_id, id, value FROM outbox ORDER BY ts, id",
    )
    .all();
}

function tableValue(
  db: SqliteDriver,
  table: "meta" | "durable_meta",
  key: string,
): string | undefined {
  return (
    db
      .prepare<{ value: string }>(`SELECT value FROM ${table} WHERE key = ?`)
      .get(key)?.value ?? undefined
  );
}

function metaValue(db: SqliteDriver, key: string): string | undefined {
  return tableValue(db, "meta", key);
}

function collectionValue(
  db: SqliteDriver,
  collection: string,
  id: string,
): unknown {
  const stored = db
    .prepare<{ value: string }>(
      "SELECT value FROM collection_rows WHERE collection = ? AND id = ?",
    )
    .get(collection, id);
  return stored ? JSON.parse(stored.value) : undefined;
}

function durableValue(db: SqliteDriver, key: string): string | undefined {
  return tableValue(db, "durable_meta", key);
}

function failingOnMarker(db: Database): SqliteDriver {
  return {
    exec: (sql) => db.exec(sql),
    transaction: (body) => db.transaction(body),
    prepare<Row>(sql: string) {
      const statement = db.prepare(sql);
      return {
        get: (...params) => statement.get(...params) as Row | null,
        all: (...params) => statement.all(...params) as Row[],
        run(...params) {
          if (params[0] === LEGACY_MIGRATION_KEY)
            throw new Error("killed before commit");
          return statement.run(...params);
        },
        finalize: () => statement.finalize(),
      };
    },
  };
}

describe("legacy storage migration", () => {
  test("a fresh install migrates nothing and records the marker", async () => {
    const db = new Database(":memory:");
    expect(await migrateLegacyStorage(db, {})).toMatchObject({
      status: "migrated",
      outbox: 0,
      skipped: 0,
    });
    expect(durableValue(db, LEGACY_MIGRATION_KEY)).toBeDefined();
  });

  test("copies unsent outbox rows byte for byte with the legacy cache", async () => {
    const db = new Database(":memory:");
    const result = await migrateLegacyStorage(db, sources());
    expect(result).toMatchObject({ status: "migrated", outbox: 3 });
    expect(outboxRows(db)).toEqual([
      { account_id: OWNER, id: "send-1", value: sendJson },
      { account_id: OWNER, id: "kv-1", value: JSON.stringify(kvOutboxEntry) },
      { account_id: OWNER, id: "edit-1", value: editJson },
    ]);
    expect(
      createSqliteOutbox(db, OWNER)
        .load()
        .map(({ id }) => id),
    ).toEqual(["send-1", "kv-1", "edit-1"]);
    expect(metaValue(db, "theme")).toBe(JSON.stringify("dark"));
    expect(durableValue(db, "pendingInput:v1:user_a:p1")).toBe(
      JSON.stringify({ id: "p1" }),
    );
    const rows = db
      .prepare<{ collection: string; id: string }>(
        "SELECT collection, id FROM collection_rows ORDER BY collection, id",
      )
      .all();
    expect(rows).toEqual([
      { collection: "conversations", id: "c1" },
      { collection: "docs", id: "d1" },
      { collection: "tasks", id: "t1" },
    ]);
    expect(messageStorage(db).load("c1")).toMatchObject({
      messages: [{ _id: "m1", content: "hello" }],
      pagination: { cursor: "p1" },
      userMessages: [{ _id: "u1", content: "mine" }],
    });
  });

  test("skips corrupt cache entries without losing outbox rows", async () => {
    const db = new Database(":memory:");
    const result = await migrateLegacyStorage(db, sources());
    expect(result).toMatchObject({ status: "migrated", skipped: 5 });
    expect(metaValue(db, "broken")).toBeUndefined();
    expect(messageStorage(db).load("c2")).toBeNull();
    expect(outboxRows(db)).toHaveLength(3);
  });

  test("a second run is a no-op that ignores later legacy rows", async () => {
    const db = new Database(":memory:");
    await migrateLegacyStorage(db, sources());
    let read = false;
    const result = await migrateLegacyStorage(db, {
      outbox: [
        {
          async rows() {
            read = true;
            return [];
          },
        },
      ],
    });
    expect(result).toEqual({ status: "already-migrated" });
    expect(read).toBe(false);
    expect(outboxRows(db)).toHaveLength(3);
  });

  test("a crash before commit retries with no lost or duplicate rows", async () => {
    const file = new Database(":memory:");
    const crashed = await migrateLegacyStorage(
      failingOnMarker(file),
      sources(),
    );
    expect(crashed.status).toBe("failed");
    expect(outboxRows(file)).toEqual([]);
    expect(durableValue(file, LEGACY_MIGRATION_KEY)).toBeUndefined();

    const retried = await migrateLegacyStorage(file, sources());
    expect(retried).toMatchObject({ status: "migrated", outbox: 3 });
    expect(outboxRows(file).map(({ id }) => id)).toEqual([
      "send-1",
      "kv-1",
      "edit-1",
    ]);
  });

  test("a legacy source that cannot be read leaves the migration to retry", async () => {
    const db = new Database(":memory:");
    const failed = await migrateLegacyStorage(db, {
      kv: [
        {
          async entries() {
            throw new Error("locked");
          },
        },
      ],
    });
    expect(failed.status).toBe("failed");
    expect(durableValue(db, LEGACY_MIGRATION_KEY)).toBeUndefined();
    expect(await migrateLegacyStorage(db, sources())).toMatchObject({
      status: "migrated",
      outbox: 3,
    });
  });

  test("clearing the cache tables keeps durable state and does not rerun the migration", async () => {
    const db = new Database(":memory:");
    await migrateLegacyStorage(db, sources());
    db.exec("DELETE FROM outbox WHERE id = 'send-1'");
    clearCacheTables(db);
    expect(durableValue(db, LEGACY_MIGRATION_KEY)).toBeDefined();
    expect(durableValue(db, "notifCatchUp:host:user_a")).toBe(
      JSON.stringify({ seq: 7 }),
    );
    expect(durableValue(db, "pendingInput:v1:user_a:p1")).toBe(
      JSON.stringify({ id: "p1" }),
    );
    expect(await migrateLegacyStorage(db, sources())).toEqual({
      status: "already-migrated",
    });
    expect(outboxRows(db).map(({ id }) => id)).toEqual(["kv-1", "edit-1"]);
    expect(metaValue(db, "theme")).toBeUndefined();
    expect(db.prepare("SELECT id FROM collection_rows").all()).toEqual([]);
    expect(messageStorage(db).load("c1")).toBeNull();
  });

  test("keeps the dispatch database copy when the key-value outbox repeats an id", async () => {
    const db = new Database(":memory:");
    const kvCopy = entry("send-1", 99, { args: ["conv", { text: "stale" }] });
    const result = await migrateLegacyStorage(db, {
      outbox: [
        sqliteLegacyOutboxSource(
          legacyDispatch([[OWNER, "send-1", sendJson, 10]]),
        ),
      ],
      kv: [
        sqliteLegacyKvSource(
          legacyKv({ dispatchOutbox: JSON.stringify([kvCopy]) }),
        ),
      ],
    });
    expect(result).toMatchObject({ status: "migrated", outbox: 1 });
    expect(outboxRows(db)).toEqual([
      { account_id: OWNER, id: "send-1", value: sendJson },
    ]);
  });

  test("does not overwrite a newer catch-up watermark with the legacy copy", async () => {
    const db = new Database(":memory:");
    const storage = createSqliteCatchUpStorage(db, null);
    await storage.setItem(
      "notifCatchUp:host:user_a",
      JSON.stringify({ seq: 40 }),
    );
    expect(await migrateLegacyStorage(db, sources())).toMatchObject({
      status: "migrated",
    });
    expect(await storage.getItem("notifCatchUp:host:user_a")).toBe(
      JSON.stringify({ seq: 40 }),
    );
  });

  test("skips a key-value outbox entry with no account and no current user", async () => {
    const db = new Database(":memory:");
    const result = await migrateLegacyStorage(db, {
      kv: [
        sqliteLegacyKvSource(
          legacyKv({
            dispatchOutbox: JSON.stringify([
              entry("blank", 1, { accountId: " " }),
              entry("missing", 2, { accountId: undefined }),
            ]),
          }),
        ),
      ],
    });
    expect(result).toMatchObject({ status: "migrated", outbox: 0, skipped: 2 });
    expect(outboxRows(db)).toEqual([]);
  });

  test("a retry keeps cache rows written after the failed attempt", async () => {
    const file = new Database(":memory:");
    expect(
      (await migrateLegacyStorage(failingOnMarker(file), sources())).status,
    ).toBe("failed");
    const messages = messageStorage(file);
    file
      .prepare("INSERT INTO meta (key, value) VALUES (?, ?)")
      .run("theme", JSON.stringify("light"));
    file
      .prepare(
        "INSERT INTO collection_rows (collection, id, timestamp, value) VALUES (?, ?, NULL, ?)",
      )
      .run("tasks", "t1", JSON.stringify({ _id: "t1", title: "newer" }));
    messages.write("c1", [{ _id: "m9", timestamp: 9, content: "newer" }], {
      cursor: "p9",
    });
    messages.writeUserMessages("c1", [{ _id: "u9", content: "newer" }]);

    expect(await migrateLegacyStorage(file, sources())).toMatchObject({
      status: "migrated",
      outbox: 3,
    });
    expect(metaValue(file, "theme")).toBe(JSON.stringify("light"));
    expect(collectionValue(file, "tasks", "t1")).toEqual({
      _id: "t1",
      title: "newer",
    });
    expect(messages.load("c1")).toMatchObject({
      messages: [{ _id: "m9", content: "newer" }],
      pagination: { cursor: "p9" },
      userMessages: [{ _id: "u9", content: "newer" }],
    });
  });

  test("adds legacy user messages to a conversation that has none", async () => {
    const db = new Database(":memory:");
    prepareMobileCache(db);
    const messages = messageStorage(db);
    messages.write("c1", [{ _id: "m9", timestamp: 9, content: "newer" }], {
      cursor: "p9",
    });
    await migrateLegacyStorage(db, sources());
    expect(messages.load("c1")).toMatchObject({
      messages: [{ _id: "m9", content: "newer" }],
      userMessages: [{ _id: "u1", content: "mine" }],
    });
  });

  test("a legacy per-row entry wins over the same row in a legacy blob", async () => {
    const db = new Database(":memory:");
    await migrateLegacyStorage(db, {
      kv: [
        sqliteLegacyKvSource(
          legacyKv({
            "col:tasks": JSON.stringify({ t1: { _id: "t1", title: "blob" } }),
            "col:tasks:t1": JSON.stringify({ _id: "t1", title: "row" }),
          }),
        ),
      ],
    });
    expect(collectionValue(db, "tasks", "t1")).toEqual({
      _id: "t1",
      title: "row",
    });
  });

  test("a retry under another account adopts only account-keyed state", async () => {
    const db = new Database(":memory:");
    prepareMobileCache(db);
    db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run(
      "currentUser",
      JSON.stringify({ _id: "user_b" }),
    );
    expect(await migrateLegacyStorage(db, sources())).toMatchObject({
      status: "migrated",
      outbox: 3,
      collectionRows: 0,
      meta: 0,
      conversations: 0,
    });
    expect(metaValue(db, "currentUser")).toBe(
      JSON.stringify({ _id: "user_b" }),
    );
    expect(metaValue(db, "theme")).toBeUndefined();
    expect(db.prepare("SELECT id FROM collection_rows").all()).toEqual([]);
    expect(messageStorage(db).load("c1")).toBeNull();
    expect(outboxRows(db).map(({ account_id }) => account_id)).toEqual([
      OWNER,
      OWNER,
      OWNER,
    ]);
    expect(durableValue(db, "pendingInput:v1:user_a:p1")).toBe(
      JSON.stringify({ id: "p1" }),
    );
  });

  test("carries the catch-up watermark into the durable table", async () => {
    const db = new Database(":memory:");
    await migrateLegacyStorage(db, sources());
    const storage = createSqliteCatchUpStorage(db, null);
    expect(await storage.getItem("notifCatchUp:host:user_a")).toBe(
      JSON.stringify({ seq: 7 }),
    );
  });
});

describe("catch-up storage", () => {
  test("adopts a legacy watermark once and then keeps its own", async () => {
    const db = new Database(":memory:");
    const legacy = new Map([["notifCatchUp:h:u", '{"seq":3}']]);
    const storage = createSqliteCatchUpStorage(db, {
      getItem: async (key) => legacy.get(key) ?? null,
    });
    expect(await storage.getItem("notifCatchUp:h:u")).toBe('{"seq":3}');
    legacy.set("notifCatchUp:h:u", '{"seq":1}');
    expect(await storage.getItem("notifCatchUp:h:u")).toBe('{"seq":3}');
    await storage.setItem("notifCatchUp:h:u", '{"seq":9}');
    expect(await storage.getItem("notifCatchUp:h:u")).toBe('{"seq":9}');
    expect(await storage.getItem("notifCatchUp:h:other")).toBeNull();
  });
});
