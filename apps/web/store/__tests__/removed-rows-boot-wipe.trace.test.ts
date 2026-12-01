import "./fixtures/signedInPrincipal";
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Patch } from "mutative";
import { removedRowsWindowId } from "../removed-rows";
import { deleteAllowed } from "../idb-collection-diff";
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

describe("the boot write of a per-window key (the rule of interest-scope sync 7)", () => {
  test("deleteAllowed protects rows belonging to another window", () => {
    expect(deleteAllowed(KEY, siblingId, {}, removedRowsWindowId())).toBe(
      false,
    );
    expect(deleteAllowed(KEY, ownId, {}, removedRowsWindowId())).toBe(true);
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
