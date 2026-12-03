import { afterEach, describe, expect, test } from "bun:test";
import {
  transactAfterCommit,
  type SqliteDriver,
} from "@platform/engine/sqlite";
import type { Patch } from "mutative";
import {
  _resetSnapshotLedger,
  noteAuthorizedDeletes,
} from "../src/collection-diff";
import { collectionStorage } from "../src/sqlite/collections";
import { convexId, openCache, testRules } from "./sqlite-fixture";

afterEach(() => _resetSnapshotLedger());

const replace = (key: string, id?: string, value?: unknown): Patch =>
  id === undefined
    ? { op: "replace", path: [key], value }
    : { op: "replace", path: [key, id], value };

function write(
  db: SqliteDriver,
  storage: ReturnType<typeof collectionStorage>,
  patches: Patch[],
  state: Record<string, any>,
) {
  transactAfterCommit(db, (afterCommit) =>
    storage.write(patches, state, afterCommit),
  );
}

const load = (
  db: SqliteDriver,
  storage: ReturnType<typeof collectionStorage>,
  context: Record<string, any> = {},
) =>
  transactAfterCommit(db, (afterCommit) =>
    storage.load(undefined, context, afterCommit),
  );

describe("collection storage", () => {
  test("round-trips collection rows and meta, and skips journal keys", () => {
    const db = openCache();
    const storage = collectionStorage(db, testRules());
    const task = { _id: convexId(1), title: "A", updated_at: 5 };
    write(
      db,
      storage,
      [
        replace("tasks", task._id, task),
        replace("theme"),
        replace("pending"),
        replace("unknown"),
      ],
      {
        tasks: { [task._id]: task },
        theme: "dark",
        pending: { x: 1 },
        unknown: 1,
      },
    );
    expect(load(db, storage)).toEqual({
      theme: "dark",
      tasks: { [task._id]: task },
    });
    expect(
      db
        .prepare<{ timestamp: number }>(
          "SELECT timestamp FROM collection_rows WHERE id = ?",
        )
        .get(task._id)?.timestamp,
    ).toBe(5);
  });

  test("keeps a server row that left memory and deletes a local stub", () => {
    const db = openCache();
    const storage = collectionStorage(db, testRules());
    const server = { _id: convexId(2) };
    const stub = { _id: "temp_1" };
    write(
      db,
      storage,
      [replace("tasks", server._id), replace("tasks", stub._id)],
      {
        tasks: { [server._id]: server, [stub._id]: stub },
      },
    );
    write(
      db,
      storage,
      [replace("tasks", server._id), replace("tasks", stub._id)],
      {
        tasks: {},
      },
    );
    expect(load(db, storage)).toEqual({ tasks: { [server._id]: server } });
  });

  test("deletes a server row once an exclude or an authorized delete names it", () => {
    const db = openCache();
    const storage = collectionStorage(db, testRules());
    const a = { _id: convexId(3) };
    const b = { _id: convexId(4) };
    write(db, storage, [replace("tasks", a._id), replace("tasks", b._id)], {
      tasks: { [a._id]: a, [b._id]: b },
    });
    noteAuthorizedDeletes("tasks", [b._id]);
    write(db, storage, [replace("tasks", a._id), replace("tasks", b._id)], {
      tasks: {},
      pending: { [`tasks:${a._id}`]: { type: "exclude" } },
    });
    expect(load(db, storage)).toBeNull();
  });

  test("applies the injected retention, validator and hydrator at load", () => {
    const db = openCache();
    const storage = collectionStorage(
      db,
      testRules({
        retention: {
          tasks: (rows) => ({
            keep: rows.filter((row) => !row.old),
            drop: rows.filter((row) => row.old).map((row) => row._id),
          }),
        },
        rowValidator: (key) =>
          key === "tasks" ? (row) => row.valid !== false : undefined,
        rowHydrator: (key) =>
          key === "tasks" ? (row) => ({ ...row, hydrated: true }) : undefined,
      }),
    );
    const rows = {
      [convexId(5)]: { _id: convexId(5) },
      [convexId(6)]: { _id: convexId(6), old: true },
      [convexId(7)]: { _id: convexId(7), valid: false },
    };
    write(
      db,
      storage,
      Object.keys(rows).map((id) => replace("tasks", id)),
      { tasks: rows },
    );
    expect(load(db, storage)).toEqual({
      tasks: { [convexId(5)]: { _id: convexId(5), hydrated: true } },
    });
    expect(storage.rows.all("tasks")).toEqual([
      { id: convexId(5), row: { _id: convexId(5), hydrated: true } },
    ]);
  });

  test("strips scope cursors from syncMeta and exposes them as scope meta", () => {
    const db = openCache();
    const storage = collectionStorage(db, testRules());
    storage.setMeta("syncMeta", { tasks: 1, "synclog:v1:team:t": 2 });
    storage.setMeta("synclog:v1:user:u", { position: 1, v: 1 });
    storage.setMeta("synclog:v1:team:t", { position: 2, v: 1 });
    expect(storage.getMeta("syncMeta")).toEqual({ tasks: 1 });
    storage.scopeMeta.deleteTeamCursors();
    expect(storage.scopeMeta.entries()).toEqual([
      { key: "synclog:v1:user:u", value: { position: 1, v: 1 } },
    ]);
  });

  test("deletes the removed rows of one scope", () => {
    const db = openCache();
    const storage = collectionStorage(db, testRules());
    storage.rows.put("removedRows", "w:1", { _id: "w:1", scope: "a" });
    storage.rows.put("removedRows", "w:2", { _id: "w:2", scope: "b" });
    storage.scopeMeta.deleteRemovedRows("a");
    expect(storage.rows.get("removedRows", "w:1")).toBeUndefined();
    expect(storage.rows.get("removedRows", "w:2")).toEqual({
      _id: "w:2",
      scope: "b",
    });
  });

  test("lists doc detail refs oldest first and deletes them", () => {
    const db = openCache();
    const storage = collectionStorage(db, testRules());
    storage.rows.put("docDetails", "d2", { _id: "d2", _cachedAt: 20 });
    storage.rows.put("docDetails", "d1", {
      _id: "d1",
      _cachedAt: 10,
      workspace: "team:1",
    });
    storage.rows.put("docDetails", "d0", { _id: "d0" });
    expect(storage.readDocDetailRefs()).toEqual([
      { _id: "d0", workspace: undefined, cachedAt: null },
      { _id: "d1", workspace: "team:1", cachedAt: 10 },
      { _id: "d2", workspace: undefined, cachedAt: 20 },
    ]);
    expect(storage.deleteDocDetails(["d1"])).toEqual(["d1"]);
    expect(storage.readDocDetailRefs().map((ref) => ref._id)).toEqual([
      "d0",
      "d2",
    ]);
  });
});
