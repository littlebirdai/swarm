import { afterEach, expect, test } from "bun:test";
import {
  clientOptions,
  removeTempDirs,
  tempDir,
} from "./__tests__/client-harness";
import { createFakeJournal, patch } from "./__tests__/worker-testkit";
import { createSqliteWorkerClient } from "./worker-client";

afterEach(removeTempDirs);

const scope = "project:project";
const rowKeys = () => [] as string[];
const noProtection = () => new Set<string>();

test("an unreadable outbox or superseded fence leaves the scope row and cursor untouched", async () => {
  const journal = createFakeJournal();
  const client = createSqliteWorkerClient(
    clientOptions(tempDir("scope-fence-"), { journal }),
  );
  const storage = client.scopeStorage!;
  const row = { _id: "a".repeat(32), home_scope: scope, short_id: "ct-1" };
  const commit = {
    scope,
    mode: "settle",
    cursor: { position: 5, v: 1 },
    rows: [{ collection: "tasks", id: row._id, row: null }],
  } as const;
  try {
    await client.loadCache(["tasks"]);
    client.setHydrating(false);
    client.writePatches([patch("tasks", row._id)], {
      tasks: { [row._id]: row },
    });
    await client.flushPersistence();
    journal.loadOutboxStrict = async () => {
      throw new Error("storage refused");
    };
    await expect(
      storage.commit(
        { ...commit, rows: [...commit.rows] },
        () => true,
        rowKeys,
        noProtection,
      ),
    ).rejects.toThrow("storage refused");

    let current = true;
    journal.loadOutboxStrict = async () => {
      current = false;
      return [];
    };
    await expect(
      storage.commit(
        { ...commit, rows: [...commit.rows] },
        () => current,
        rowKeys,
        noProtection,
      ),
    ).rejects.toThrow();
    const replica = await storage.loadReplica(() => true);
    expect(replica.rows.tasks?.[row._id]).toEqual(row);
    expect(replica.records.cursors).toEqual({});
  } finally {
    await client.close();
  }
});

test("scope eviction defers an unsent draft held only in SQLite", async () => {
  const journal = createFakeJournal();
  journal.loadOutboxStrict = journal.loadOutbox;
  const client = createSqliteWorkerClient(
    clientOptions(tempDir("scope-eviction-"), { journal }),
  );
  const storage = client.scopeStorage!;
  const draft = { _id: "draft", home_scope: scope, short_id: "ct-1" };
  const synced = { _id: "a".repeat(32), home_scope: scope, short_id: "ct-1" };
  try {
    await client.loadCache(["tasks"]);
    client.setHydrating(false);
    client.writePatches(
      [patch("tasks", draft._id), patch("tasks", synced._id)],
      {
        tasks: { [draft._id]: draft, [synced._id]: synced },
      },
    );
    await client.flushPersistence();
    const result = await storage.commit(
      {
        scope,
        mode: "evicted",
        rows: [],
        cursor: null,
        claims: { viewer: "userA", subscribed: [] },
      },
      () => true,
      rowKeys,
      noProtection,
    );
    expect((await storage.loadReplica(() => true)).rows.tasks).toEqual({
      [draft._id]: draft,
    });
    expect(result.deferrals["tasks:draft"]).toMatchObject({
      scope,
      reason: "evicted",
    });
  } finally {
    await client.close();
  }
});
