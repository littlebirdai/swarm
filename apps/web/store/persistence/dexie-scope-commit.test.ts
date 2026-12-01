import { authPrincipal } from "../../lib/authPrincipal";
import { expect, spyOn, test } from "bun:test";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import {
  installSignedInPrincipal,
  TEST_PRINCIPAL,
} from "../__tests__/fixtures/signedInPrincipal";
import { _reopenForTests, COLLECTION_TABLES, db } from "./db";
import { loadScopeRecords, writeScopeCommit } from "./dexie-scope-commit";
import { OutboxReadError, type OutboxEntry } from "./outbox";

const rowKeys = (entry: OutboxEntry) => entry.args as string[];
const noProtection = () => new Set<string>();
const scope = "project:project";
const principal = TEST_PRINCIPAL;

test("scope commit records the cursor and deferral in the same cache as its rows", async () => {
  installSignedInPrincipal();
  authPrincipal.check();
  await _reopenForTests({ indexedDB: new IDBFactory(), IDBKeyRange });
  await COLLECTION_TABLES.tasks.bulkPut([
    { _id: "protected" },
    { _id: "gone" },
  ]);
  await db.dispatchOutbox.put({
    id: "pending-edit",
    action: "updateTask",
    args: ["tasks:protected"],
    patches: {},
    result: null,
    ts: 1,
    accountId: principal,
  });
  const commit = await writeScopeCommit(
    {
      scope,
      mode: "settle",
      cursor: { position: 5, v: 1 },
      rows: [
        { collection: "tasks", id: "new", row: { _id: "new" } },
        { collection: "tasks", id: "protected", row: null },
        { collection: "tasks", id: "gone", row: null },
      ],
    },
    () => true,
    rowKeys,
    noProtection,
  );
  expect(commit.rows.map((row) => row.id)).toEqual(["new", "gone"]);
  expect(await COLLECTION_TABLES.tasks.get("gone")).toBeUndefined();
  expect(await COLLECTION_TABLES.tasks.get("new")).toEqual({ _id: "new" });
  expect(await COLLECTION_TABLES.tasks.get("protected")).toEqual({
    _id: "protected",
  });
  expect(await loadScopeRecords(() => true)).toEqual({
    cursors: { [scope]: { position: 5, v: 1 } },
    tombstones: {},
    deferred: {
      "tasks:protected": {
        collection: "tasks",
        id: "protected",
        scope,
        reason: "pruned",
      },
    },
  });
});

test("an outbox read failure leaves both the cached row and cursor untouched", async () => {
  installSignedInPrincipal();
  authPrincipal.check();
  await _reopenForTests({ indexedDB: new IDBFactory(), IDBKeyRange });
  await COLLECTION_TABLES.tasks.put({ _id: "held" });
  const read = spyOn(db.dispatchOutbox, "toArray").mockRejectedValue(
    new Error("storage refused"),
  );
  try {
    await expect(
      writeScopeCommit(
        {
          scope,
          mode: "delta",
          cursor: { position: 4, v: 1 },
          rows: [{ collection: "tasks", id: "held", row: null }],
        },
        () => true,
        rowKeys,
        noProtection,
      ),
    ).rejects.toBeInstanceOf(OutboxReadError);
    expect(await COLLECTION_TABLES.tasks.get("held")).toEqual({ _id: "held" });
    expect((await loadScopeRecords(() => true)).cursors).toEqual({});
  } finally {
    read.mockRestore();
  }
});

test("losing the window fence during the transaction rolls back removals", async () => {
  installSignedInPrincipal();
  authPrincipal.check();
  await _reopenForTests({ indexedDB: new IDBFactory(), IDBKeyRange });
  const tasks = COLLECTION_TABLES.tasks;
  await tasks.put({ _id: "held" });
  let current = true;
  const original = tasks.bulkDelete.bind(tasks);
  const race = spyOn(tasks, "bulkDelete").mockImplementation(async (ids) => {
    await original(ids);
    current = false;
  });
  try {
    await expect(
      writeScopeCommit(
        {
          scope,
          mode: "revoked",
          cursor: null,
          tombstone: { teamId: "team", denyUntil: 123 },
          rows: [{ collection: "tasks", id: "held", row: null }],
        },
        () => current,
        rowKeys,
        noProtection,
      ),
    ).rejects.toThrow("fence");
    expect(await tasks.get("held")).toEqual({ _id: "held" });
    expect((await loadScopeRecords(() => true)).tombstones).toEqual({});
  } finally {
    race.mockRestore();
  }
});

test("eviction preserves a local draft found only in IndexedDB", async () => {
  installSignedInPrincipal();
  authPrincipal.check();
  await _reopenForTests({ indexedDB: new IDBFactory(), IDBKeyRange });
  const synced = "a".repeat(32);
  const draft = { _id: "temp_edit", home_scope: scope };
  await COLLECTION_TABLES.tasks.bulkPut([
    draft,
    { _id: synced, home_scope: scope },
  ]);
  const result = await writeScopeCommit(
    {
      scope,
      mode: "evicted",
      rows: [],
      cursor: null,
      claims: { viewer: principal, subscribed: [] },
    },
    () => true,
    rowKeys,
    noProtection,
  );
  expect(await COLLECTION_TABLES.tasks.toArray()).toEqual([draft]);
  expect(result.deferrals["tasks:temp_edit"]).toMatchObject({
    scope,
    reason: "evicted",
  });
});
