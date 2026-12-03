import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import {
  encode,
  openUserVersionSchema,
  readUserVersion,
  transactAfterCommit,
  UnencodableValueError,
  UNSUPPORTED_VERSION_MESSAGE,
  type SqliteDriver,
} from "./index";

const create = "CREATE TABLE items (id TEXT PRIMARY KEY, value TEXT NOT NULL);";

function driver(): SqliteDriver {
  return new Database(":memory:");
}

describe("openUserVersionSchema", () => {
  it("creates the schema once and stamps the version", () => {
    const db = driver();
    openUserVersionSchema(db, { version: 3, readOnly: false, create });
    expect(readUserVersion(db)).toBe(3);
    openUserVersionSchema(db, { version: 3, readOnly: false, create });
    db.prepare("INSERT INTO items VALUES (?, ?)").run("a", "1");
    expect(db.prepare<{ n: number }>("SELECT count(*) AS n FROM items").get()?.n).toBe(1);
  });

  it("refuses an unknown version and a read-only empty file", () => {
    const db = driver();
    openUserVersionSchema(db, { version: 2, readOnly: false, create });
    expect(() =>
      openUserVersionSchema(db, { version: 5, readOnly: false, create }),
    ).toThrow(UNSUPPORTED_VERSION_MESSAGE);
    expect(() =>
      openUserVersionSchema(driver(), { version: 1, readOnly: true, create }),
    ).toThrow(UNSUPPORTED_VERSION_MESSAGE);
  });
});

describe("transactAfterCommit", () => {
  it("runs the callbacks only after the transaction commits", () => {
    const db = driver();
    openUserVersionSchema(db, { version: 1, readOnly: false, create });
    const seen: string[] = [];
    transactAfterCommit(db, (afterCommit) => {
      db.prepare("INSERT INTO items VALUES (?, ?)").run("a", "1");
      afterCommit(() => seen.push("committed"));
      seen.push("body");
    });
    expect(seen).toEqual(["body", "committed"]);
  });

  it("drops the callbacks when the body throws", () => {
    const db = driver();
    openUserVersionSchema(db, { version: 1, readOnly: false, create });
    const seen: string[] = [];
    expect(() =>
      transactAfterCommit(db, (afterCommit) => {
        db.prepare("INSERT INTO items VALUES (?, ?)").run("a", "1");
        afterCommit(() => seen.push("committed"));
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(seen).toEqual([]);
    expect(db.prepare("SELECT id FROM items").all()).toEqual([]);
  });
});

describe("encode", () => {
  it("serializes JSON values", () => {
    expect(encode({ a: 1 }, "row")).toBe('{"a":1}');
  });

  it("rejects values JSON cannot hold", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => encode(cyclic, "row")).toThrow(UnencodableValueError);
    expect(() => encode(undefined, "row")).toThrow(UnencodableValueError);
  });
});
