import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { SqliteDriver } from "@platform/engine/sqlite";
import {
  CACHE_TABLES,
  clearCacheTables,
  openSchema,
} from "../src/sqlite/schema";
import { openCache } from "./sqlite-fixture";

const tableNames = (db: SqliteDriver) =>
  db
    .prepare<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    )
    .all()
    .map(({ name }) => name);

describe("cache schema", () => {
  test("creates every cache table and stamps the version", () => {
    const db = openCache(7);
    expect(tableNames(db)).toEqual([...CACHE_TABLES].sort());
    expect(
      db.prepare<{ user_version: number }>("PRAGMA user_version").get()
        ?.user_version,
    ).toBe(7);
  });

  test("reopens the same version and refuses another", () => {
    const db = openCache(2);
    expect(() => openSchema(db, false, 2)).not.toThrow();
    expect(() => openSchema(db, false, 3)).toThrow(
      "Unsupported SQLite cache version",
    );
  });

  test("a read-only open does not create tables", () => {
    const db: SqliteDriver = new Database(":memory:");
    expect(() => openSchema(db, true)).toThrow();
    expect(tableNames(db)).toEqual([]);
  });

  test("clearCacheTables empties every table and keeps the schema", () => {
    const db = openCache();
    db.prepare("INSERT INTO meta VALUES (?, ?)").run("a", "1");
    db.prepare("INSERT INTO collection_rows VALUES (?, ?, ?, ?)").run(
      "tasks",
      "t1",
      1,
      "{}",
    );
    clearCacheTables(db);
    for (const table of CACHE_TABLES)
      expect(
        db.prepare<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).get()
          ?.n,
      ).toBe(0);
    expect(tableNames(db)).toEqual([...CACHE_TABLES].sort());
  });
});
