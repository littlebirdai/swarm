import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { OUTBOX_KEY, collectionRowKey } from "../idbCacheKeys.native";
import { nativeScopeCommitStorage } from "./native-scope-commit";

test("native scope commit rolls back on an account change and defers a row protected inside the transaction", async () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE storage (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  const held = { _id: "held" };
  const clean = { _id: "clean" };
  const scope = "project:one";
  const get = (key: string) =>
    db
      .query<{ value: string }, [string]>(
        "SELECT value FROM storage WHERE key = ?",
      )
      .get(key);
  const write = db.query("INSERT INTO storage VALUES (?, ?)");
  write.run(collectionRowKey("tasks", held._id), JSON.stringify(held));
  write.run(collectionRowKey("tasks", clean._id), JSON.stringify(clean));
  write.run(
    OUTBOX_KEY,
    JSON.stringify([{ id: "late", accountId: "owner", args: ["tasks:held"] }]),
  );
  let principal = "owner";
  let switchAccount = true;
  const storage = nativeScopeCommitStorage(
    {
      getItem: async (key) => get(key)?.value ?? null,
      removeItem: async (key) => {
        db.run("DELETE FROM storage WHERE key = ?", [key]);
      },
    },
    async () =>
      db
        .query<{ key: string }, []>("SELECT key FROM storage")
        .all()
        .map(({ key }) => key),
    async () => ({
      async getFirstAsync(statement, ...params) {
        return db.query<{ value: string }, string[]>(statement).get(...params);
      },
      async getAllAsync<T>(statement: string, ...params: string[]) {
        return db.query<T, string[]>(statement).all(...params);
      },
      async runAsync(statement, ...params) {
        db.run(statement, params);
        if (switchAccount) principal = "other";
      },
      async withExclusiveTransactionAsync(run) {
        db.exec("BEGIN IMMEDIATE");
        try {
          await run(this);
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
    }),
    OUTBOX_KEY,
    async () => [],
    async () => {},
    () => principal,
    new Map(),
  );
  const commit = () =>
    storage.writeScopeCommit(
      {
        scope,
        mode: "settle",
        cursor: { position: 7, v: 1 },
        rows: [held, clean].map(({ _id }) => ({
          collection: "tasks",
          id: _id,
          row: null,
        })),
      },
      () => true,
      (entry) => entry.args as string[],
      () => new Set(),
    );
  try {
    await expect(commit()).rejects.toThrow("fence");
    expect(get(collectionRowKey("tasks", clean._id))).not.toBeNull();
    expect((await storage.loadScopeRecords(() => true)).cursors).toEqual({});

    principal = "owner";
    switchAccount = false;
    await commit();
    expect(get(collectionRowKey("tasks", clean._id))).toBeNull();
    expect(get(collectionRowKey("tasks", held._id))?.value).toBe(
      JSON.stringify(held),
    );
    expect(await storage.loadScopeRecords(() => true)).toMatchObject({
      cursors: { [scope]: { position: 7, v: 1 } },
      deferred: { "tasks:held": { scope, reason: "pruned" } },
    });
  } finally {
    db.close();
  }
});
