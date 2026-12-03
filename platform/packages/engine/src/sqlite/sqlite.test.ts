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

  it("defers nested callbacks until the outer transaction commits", () => {
    const db = driver();
    openUserVersionSchema(db, { version: 1, readOnly: false, create });
    const seen: string[] = [];
    transactAfterCommit(db, (outerAfter) => {
      outerAfter(() => seen.push("outer-before"));
      transactAfterCommit(db, (innerAfter) => {
        db.prepare("INSERT INTO items VALUES (?, ?)").run("a", "1");
        innerAfter(() => seen.push("inner"));
      });
      seen.push("after-inner");
      outerAfter(() => seen.push("outer-after"));
    });
    expect(seen).toEqual(["after-inner", "outer-before", "inner", "outer-after"]);
  });

  it("drops nested callbacks when the outer transaction rolls back", () => {
    const db = driver();
    openUserVersionSchema(db, { version: 1, readOnly: false, create });
    const seen: string[] = [];
    expect(() =>
      transactAfterCommit(db, (outerAfter) => {
        outerAfter(() => seen.push("outer"));
        transactAfterCommit(db, (innerAfter) => {
          db.prepare("INSERT INTO items VALUES (?, ?)").run("a", "1");
          innerAfter(() => seen.push("inner"));
        });
        throw new Error("outer-boom");
      }),
    ).toThrow("outer-boom");
    expect(seen).toEqual([]);
    expect(db.prepare("SELECT id FROM items").all()).toEqual([]);
  });

  it("drops only the failed nested callbacks when the outer catches and commits", () => {
    const db = driver();
    openUserVersionSchema(db, { version: 1, readOnly: false, create });
    const seen: string[] = [];
    transactAfterCommit(db, (outerAfter) => {
      db.prepare("INSERT INTO items VALUES (?, ?)").run("keep", "1");
      outerAfter(() => seen.push("outer"));
      try {
        transactAfterCommit(db, (innerAfter) => {
          db.prepare("INSERT INTO items VALUES (?, ?)").run("drop", "2");
          innerAfter(() => seen.push("inner"));
          throw new Error("inner-boom");
        });
      } catch {}
    });
    expect(seen).toEqual(["outer"]);
    expect(db.prepare<{ id: string }>("SELECT id FROM items").all()).toEqual([
      { id: "keep" },
    ]);
  });

  it("allows an afterCommit callback to start a fresh transaction", () => {
    const db = driver();
    openUserVersionSchema(db, { version: 1, readOnly: false, create });
    const seen: string[] = [];
    transactAfterCommit(db, (outerAfter) => {
      db.prepare("INSERT INTO items VALUES (?, ?)").run("first", "1");
      outerAfter(() => {
        seen.push("first-committed");
        transactAfterCommit(db, (followUpAfter) => {
          db.prepare("INSERT INTO items VALUES (?, ?)").run("second", "2");
          followUpAfter(() => seen.push("second-committed"));
        });
      });
    });
    expect(seen).toEqual(["first-committed", "second-committed"]);
    expect(
      db.prepare<{ id: string }>("SELECT id FROM items ORDER BY id").all(),
    ).toEqual([{ id: "first" }, { id: "second" }]);
  });

  it("drops grandchild callbacks when a middle nested transaction rolls back", () => {
    const db = driver();
    openUserVersionSchema(db, { version: 1, readOnly: false, create });
    const seen: string[] = [];
    transactAfterCommit(db, (aAfter) => {
      db.prepare("INSERT INTO items VALUES (?, ?)").run("a", "1");
      aAfter(() => seen.push("a"));
      try {
        transactAfterCommit(db, (bAfter) => {
          bAfter(() => seen.push("b"));
          transactAfterCommit(db, (cAfter) => {
            db.prepare("INSERT INTO items VALUES (?, ?)").run("c", "3");
            cAfter(() => seen.push("c"));
          });
          throw new Error("b-boom");
        });
      } catch {}
    });
    expect(seen).toEqual(["a"]);
    expect(db.prepare<{ id: string }>("SELECT id FROM items").all()).toEqual([
      { id: "a" },
    ]);
  });

  it("preserves FIFO callback order across three nested transaction levels", () => {
    const db = driver();
    openUserVersionSchema(db, { version: 1, readOnly: false, create });
    const seen: string[] = [];
    transactAfterCommit(db, (aAfter) => {
      aAfter(() => seen.push("a-before"));
      transactAfterCommit(db, (bAfter) => {
        bAfter(() => seen.push("b-before"));
        transactAfterCommit(db, (cAfter) => {
          db.prepare("INSERT INTO items VALUES (?, ?)").run("c", "3");
          cAfter(() => seen.push("c"));
        });
        bAfter(() => seen.push("b-after"));
      });
      aAfter(() => seen.push("a-after"));
    });
    expect(seen).toEqual(["a-before", "b-before", "c", "b-after", "a-after"]);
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
