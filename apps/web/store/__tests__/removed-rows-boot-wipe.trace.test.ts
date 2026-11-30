import "./fixtures/signedInPrincipal";
import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import type { Patch } from "mutative";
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

const KEY = "repoBrowse";
const ownId = "w-own:repoBrowse:r1";
const siblingId = "w-sib:repoBrowse:r1";
const ownRow = { _id: ownId, scope: "w-own", repository: "a/b" };
const siblingRow = { _id: siblingId, scope: "w-sib", repository: "a/b" };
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
  test("deleteAllowed admits any window-prefixed key of a sibling tab", () => {
    expect(deleteAllowed(KEY, siblingId, {})).toBe(true);
    expect(deleteAllowed(KEY, ownId, {})).toBe(true);
  });

  test("on Dexie, the boot path wipes the sibling tab's live row", async () => {
    const table = COLLECTION_TABLES[KEY];
    await table.bulkPut([ownRow, siblingRow]);
    const loaded = await loadCache([KEY]);
    expect(Object.keys(loaded![KEY]).sort()).toEqual([ownId, siblingId].sort());
    const state = {
      ...loaded,
      [KEY]: ownOnly,
      pending: {},
    } as unknown as object;

    const transport = replicationPersistence(() => state);
    transport.bootWrite(bootReplace(), state);
    await Bun.sleep(400);
    expect((await table.toArray()).map((row) => row._id)).toEqual([ownId]);

    await table.bulkPut([siblingRow]);
    const siblingLanded = await loadCache([KEY]);
    expect(Object.keys(siblingLanded![KEY]).sort()).toEqual(
      [ownId, siblingId].sort(),
    );
    transport.persistSkipped();
    await Bun.sleep(400);
    expect((await table.toArray()).map((row) => row._id)).toEqual([ownId]);
  });

  test("on SQLite, a whole-collection replace wipes the sibling tab's live row", async () => {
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
      const loaded = (await store.loadCache([KEY])) as Record<string, object>;
      expect(Object.keys(loaded[KEY]).sort()).toEqual(
        [ownId, siblingId].sort(),
      );

      store.writePatches(bootReplace(), {
        [KEY]: ownOnly,
        ...owner,
        pending: {},
      });
      store.flushPersistence();
      const after = (await store.loadCache([KEY])) as Record<string, object>;
      expect(Object.keys(after[KEY])).toEqual([ownId]);
    } finally {
      sqldb.close();
    }
  });
});
