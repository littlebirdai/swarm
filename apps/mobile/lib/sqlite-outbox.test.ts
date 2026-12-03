import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { ActionFieldLock, OutboxEntry } from "@platform/engine";
import { createSqliteOutbox } from "./sqlite-outbox";

const lock: ActionFieldLock = {
  key: "tasks:t1:title",
  storeKey: "tasks",
  recordId: "t1",
  field: "title",
  ts: 5,
  value: "B",
  prior: "A",
  hadPrior: true,
};

function entry(id: string, ts: number, accountId = "user_a"): OutboxEntry {
  return {
    id,
    action: "updateTask",
    args: ["t1", { title: "B" }],
    patches: [],
    result: undefined,
    ts,
    accountId,
  };
}

describe("sqlite outbox", () => {
  test("keeps an enqueued entry on disk for a new connection", () => {
    const db = new Database(":memory:");
    createSqliteOutbox(db, "user_a").enqueue({
      ...entry("o2", 2),
      locks: [lock],
    });
    createSqliteOutbox(db, "user_a").enqueue(entry("o1", 1));
    expect(createSqliteOutbox(db, "user_a").load()).toEqual([
      { ...entry("o1", 1), result: undefined },
      { ...entry("o2", 2), locks: [lock] },
    ]);
  });

  test("replaces an entry with the same id and removes it", () => {
    const db = new Database(":memory:");
    const outbox = createSqliteOutbox(db, "user_a");
    outbox.enqueue(entry("o1", 1));
    outbox.enqueue({ ...entry("o1", 3), attempts: 2 });
    expect(outbox.load()).toEqual([{ ...entry("o1", 3), attempts: 2 }]);
    outbox.remove("o1");
    expect(outbox.load()).toEqual([]);
  });

  test("keeps each account's entries apart", () => {
    const db = new Database(":memory:");
    const a = createSqliteOutbox(db, "user_a");
    const b = createSqliteOutbox(db, "user_b");
    a.enqueue(entry("o1", 1, "user_b"));
    b.enqueue(entry("o1", 1, "user_b"));
    expect(a.load()).toEqual([]);
    expect(b.load().map(({ accountId }) => accountId)).toEqual(["user_b"]);
    a.remove("o1");
    expect(b.load()).toHaveLength(1);
  });

  test("drops a stored row that can never be sent", () => {
    const db = new Database(":memory:");
    const outbox = createSqliteOutbox(db, "user_a");
    outbox.enqueue(entry("good", 2));
    db.prepare("INSERT INTO outbox VALUES (?, ?, ?, ?)").run(
      "user_a",
      "bad",
      1,
      "{",
    );
    expect(outbox.load().map(({ id }) => id)).toEqual(["good"]);
    expect(
      db.prepare("SELECT id FROM outbox WHERE account_id = 'user_a'").all(),
    ).toEqual([{ id: "good" }]);
  });

  test("refuses an empty account", () => {
    expect(() => createSqliteOutbox(new Database(":memory:"), " ")).toThrow();
  });
});
