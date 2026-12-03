import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  transactAfterCommit,
  type SqliteDriver,
} from "@platform/engine/sqlite";
import {
  expoSqliteDriver,
  openMobileSqliteDriver,
  type ExpoSqliteDatabase,
  type ExpoSqliteExecuteResult,
} from "./sqlite-driver";

function expoDatabase(db: Database): ExpoSqliteDatabase & {
  unresetResults(): number;
} {
  let open = 0;
  return {
    execSync: (source) => db.exec(source),
    prepareSync(source) {
      const statement = db.prepare(source);
      return {
        executeSync<Row>(...params: Array<string | number | null>) {
          const rows = statement.all(...params) as Row[];
          const changes = db.query("SELECT changes() AS n").get() as {
            n: number;
          };
          let stepped = false;
          let reset = false;
          open += 1;
          const result: ExpoSqliteExecuteResult<Row> = {
            changes: changes.n,
            lastInsertRowId: 0,
            getFirstSync() {
              if (stepped) throw new Error("cursor shifted");
              stepped = true;
              return rows[0] ?? null;
            },
            getAllSync() {
              if (stepped) throw new Error("cursor shifted");
              stepped = true;
              return rows;
            },
            resetSync() {
              if (!reset) open -= 1;
              reset = true;
              stepped = false;
            },
          };
          return result;
        },
        finalizeSync: () => statement.finalize(),
      };
    },
    closeSync: () => db.close(),
    unresetResults: () => open,
  };
}

function drivers(): Array<[string, SqliteDriver]> {
  return [
    ["bun:sqlite", new Database(":memory:")],
    ["expo-sqlite", expoSqliteDriver(expoDatabase(new Database(":memory:")))],
  ];
}

function names(db: SqliteDriver): string[] {
  return db
    .prepare<{ name: string }>("SELECT name FROM item ORDER BY name")
    .all()
    .map(({ name }) => name);
}

describe("expo-sqlite driver", () => {
  test("prepares statements that read and write rows", () => {
    const fake = expoDatabase(new Database(":memory:"));
    const db = expoSqliteDriver(fake);
    db.exec("CREATE TABLE item (name TEXT PRIMARY KEY, size REAL)");
    const insert = db.prepare("INSERT INTO item VALUES (?, ?)");
    insert.run("a", 1);
    insert.run("b", null);
    const one = db.prepare<{ name: string; size: number | null }>(
      "SELECT name, size FROM item WHERE name = ?",
    );
    expect(one.get("a")).toEqual({ name: "a", size: 1 });
    expect(one.get("a")).toEqual({ name: "a", size: 1 });
    expect(one.get("z")).toBeNull();
    expect(names(db)).toEqual(["a", "b"]);
    expect(
      db.prepare("DELETE FROM item WHERE name = ?").run("a"),
    ).toMatchObject({ changes: 1 });
    one.finalize?.();
    expect(fake.unresetResults()).toBe(0);
  });

  for (const [label, db] of drivers()) {
    describe(label, () => {
      db.exec("CREATE TABLE item (name TEXT PRIMARY KEY)");
      const insert = db.prepare("INSERT INTO item VALUES (?)");

      test("commits a transaction and rolls back a failed one", () => {
        db.exec("DELETE FROM item");
        expect(db.transaction(() => (insert.run("a"), "done"))()).toBe("done");
        expect(() =>
          db.transaction(() => {
            insert.run("b");
            throw new Error("stop");
          })(),
        ).toThrow("stop");
        expect(names(db)).toEqual(["a"]);
      });

      test("rolls back only the inner transaction when its error is caught", () => {
        db.exec("DELETE FROM item");
        db.transaction(() => {
          insert.run("outer");
          try {
            db.transaction(() => {
              insert.run("inner");
              throw new Error("inner");
            })();
          } catch {}
          db.transaction(() => insert.run("second"))();
        })();
        expect(names(db)).toEqual(["outer", "second"]);
      });

      test("rolls back nested work when the outer transaction fails", () => {
        db.exec("DELETE FROM item");
        expect(() =>
          db.transaction(() => {
            db.transaction(() => insert.run("inner"))();
            throw new Error("outer");
          })(),
        ).toThrow("outer");
        expect(names(db)).toEqual([]);
        db.transaction(() => insert.run("after"))();
        expect(names(db)).toEqual(["after"]);
      });

      test("runs nested after-commit callbacks once the outer commit lands", () => {
        db.exec("DELETE FROM item");
        const seen: string[] = [];
        transactAfterCommit(db, (outer) => {
          outer(() => seen.push("outer"));
          transactAfterCommit(db, (inner) => {
            insert.run("x");
            inner(() => seen.push(`inner:${names(db).join()}`));
          });
          expect(seen).toEqual([]);
        });
        expect(seen).toEqual(["outer", "inner:x"]);
      });

      test("drops nested after-commit callbacks when the outer transaction fails", () => {
        db.exec("DELETE FROM item");
        const seen: string[] = [];
        expect(() =>
          transactAfterCommit(db, () => {
            transactAfterCommit(db, (inner) => {
              insert.run("y");
              inner(() => seen.push("inner"));
            });
            throw new Error("outer");
          }),
        ).toThrow("outer");
        expect(seen).toEqual([]);
        expect(names(db)).toEqual([]);
      });
    });
  }

  test("opens nothing when the native module is absent", () => {
    expect(openMobileSqliteDriver("codecast-test.db")).toBeNull();
  });
});
