import "./fixtures/signedInPrincipal";
import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import type { Patch } from "mutative";
import { removedRowsWindowId } from "../removed-rows";
import { deleteAllowed } from "../idb-collection-diff";
import { replicationPersistence } from "../storage-transport";
import {
  resetCollectionWrites,
  writePatchesToIDB,
} from "../persistence/collection-writer";
import { loadCache } from "../persistence/boot-loader";
import { _reopenForTests, COLLECTION_TABLES, db } from "../persistence/db";
import { createSqliteCache } from "../persistence/sqlite/cache-storage";
import { authPrincipal } from "../../lib/authPrincipal";

const KEY = "removedRows";
const ownId = removedRowsWindowId() + ":docs:r1";
const siblingId = "w-sib:docs:r1";
const ownRow = {
  _id: ownId,
  scope: "dir:alpha",
  mark: "probing",
  row: { _id: "r1" },
  at: Date.now(),
};
const siblingRow = { ...ownRow, _id: siblingId };
const ownOnly = { [ownId]: ownRow };

const bootReplace = (): Patch[] => [
  { op: "replace", path: [KEY], value: ownOnly },
];

beforeEach(async () => {
  resetCollectionWrites();
  await _reopenForTests({ indexedDB: new IDBFactory(), IDBKeyRange });
  await db.meta.put({ key: "currentUser", value: { _id: "userA" } });
});

describe("the boot write of a per-window key (the rule of interest-scope sync 7)", () => {
  test("deleteAllowed protects rows belonging to another window", () => {
    expect(deleteAllowed(KEY, siblingId, {}, removedRowsWindowId())).toBe(
      false,
    );
    expect(deleteAllowed(KEY, ownId, {}, removedRowsWindowId())).toBe(true);
  });

  test("on Dexie, the boot path preserves the sibling tab's live row", async () => {
    const table = COLLECTION_TABLES[KEY];
    await table.bulkPut([ownRow, siblingRow]);
    const loaded = await loadCache([KEY]);
    expect(Object.keys(loaded![KEY])).toEqual([ownId]);
    const state = {
      ...loaded,
      [KEY]: ownOnly,
      pending: {},
    } as unknown as object;

    const transport = replicationPersistence(() => state);
    transport.bootWrite(bootReplace(), state);
    await Bun.sleep(400);
    expect((await table.toArray()).map((row) => row._id).sort()).toEqual(
      [ownId, siblingId].sort(),
    );

    await table.bulkPut([siblingRow]);
    const siblingLanded = await loadCache([KEY]);
    expect(Object.keys(siblingLanded![KEY])).toEqual([ownId]);
    transport.persistSkipped();
    await Bun.sleep(400);
    expect((await table.toArray()).map((row) => row._id).sort()).toEqual(
      [ownId, siblingId].sort(),
    );
  });

  test("on SQLite, a whole-collection replace preserves the sibling tab's live row", async () => {
    const sqldb = new Database(":memory:");
    try {
      const store = createSqliteCache(sqldb, authPrincipal);
      sqldb
        .query("INSERT OR REPLACE INTO meta VALUES ('cacheOwner', ?)")
        .run(JSON.stringify({ principal: "userA" }));
      sqldb
        .query("INSERT OR REPLACE INTO meta VALUES ('currentUser', ?)")
        .run(JSON.stringify({ _id: "userA" }));
      const withBoth = { [KEY]: { [ownId]: ownRow, [siblingId]: siblingRow } };
      const owner = { currentUser: { _id: "userA" } };
      store.writePatches(
        [{ op: "replace", path: [KEY], value: withBoth[KEY] }],
        { ...withBoth, ...owner, pending: {} },
      );
      store.flushPersistence();
      store.flushBatch({
        patches: bootReplace(),
        state: { [KEY]: ownOnly, ...owner, pending: {} },
        removedRowsWindow: removedRowsWindowId(),
      });
      const own = await store.loadCache([KEY], {
        removedRowsWindow: removedRowsWindowId(),
      });
      const sibling = await store.loadCache([KEY], {
        removedRowsWindow: "w-sib",
      });
      expect(Object.keys(own?.[KEY] ?? {})).toEqual([ownId]);
      expect(Object.keys(sibling?.[KEY] ?? {})).toEqual([siblingId]);
    } finally {
      sqldb.close();
    }
  });
});
