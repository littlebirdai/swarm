import { describe, expect, test } from "bun:test";
import { transactAfterCommit } from "@platform/engine/sqlite";
import { MESSAGE_PAGE_SIZE } from "../src/cache-retention";
import { messageStorage } from "../src/sqlite/messages";
import { openCache } from "./sqlite-fixture";

const message = (n: number) => ({
  _id: `m${n}`,
  timestamp: 1_000 + n,
  content: `message ${n}`,
});

describe("message storage", () => {
  test("round-trips a transcript tail with its pagination", () => {
    const db = openCache();
    const messages = messageStorage(db);
    messages.write("c1", [message(1), message(2)], { cursor: "x" });
    expect(messages.load("c1")).toEqual({
      messages: [message(1), message(2)],
      pagination: { cursor: "x" },
      latestTimestamp: 1_002,
      userMessages: undefined,
    });
    expect(messages.load("missing")).toBeNull();
  });

  test("keeps only the newest page and marks older rows on the server", () => {
    const db = openCache();
    const messages = messageStorage(db);
    const all = Array.from({ length: MESSAGE_PAGE_SIZE + 5 }, (_, i) =>
      message(i),
    );
    messages.write("c1", all, undefined);
    const loaded = messages.load("c1")!;
    expect(loaded.messages).toHaveLength(MESSAGE_PAGE_SIZE);
    expect(loaded.messages[0]._id).toBe("m5");
    expect(loaded.pagination).toEqual({ hasMoreAbove: true });
  });

  test("a rewrite removes rows the new tail no longer holds", () => {
    const db = openCache();
    const messages = messageStorage(db);
    messages.write("c1", [message(1), message(2)], undefined);
    messages.write("c1", [message(2), message(3)], undefined);
    expect(messages.load("c1")!.messages.map((row) => row._id)).toEqual([
      "m2",
      "m3",
    ]);
  });

  test("stores the navigator list beside the transcript", () => {
    const db = openCache();
    const messages = messageStorage(db);
    messages.write("c1", [message(1)], undefined);
    messages.writeUserMessages("c1", [message(1), null]);
    expect(messages.load("c1")!.userMessages).toEqual([message(1)]);
  });

  test("delete removes the transcript and its metadata", () => {
    const db = openCache();
    const messages = messageStorage(db);
    messages.write("c1", [message(1)], undefined);
    messages.delete(["c1"]);
    expect(messages.load("c1")).toBeNull();
    expect(
      db.prepare<{ n: number }>("SELECT count(*) AS n FROM message_rows").get()
        ?.n,
    ).toBe(0);
  });

  test("retain drops transcripts past the age limit once per interval", () => {
    const db = openCache();
    const messages = messageStorage(db);
    messages.write("old", [message(1)], undefined);
    messages.write(
      "new",
      [{ ...message(2), timestamp: Date.now() }],
      undefined,
    );
    db.prepare("UPDATE conversation_meta SET touched_at = ? WHERE id = ?").run(
      0,
      "old",
    );
    transactAfterCommit(db, (afterCommit) => messages.retain(afterCommit));
    expect(messages.load("old")).toBeNull();
    expect(messages.load("new")).not.toBeNull();

    messages.write("old", [message(1)], undefined);
    db.prepare("UPDATE conversation_meta SET touched_at = ? WHERE id = ?").run(
      0,
      "old",
    );
    transactAfterCommit(db, (afterCommit) => messages.retain(afterCommit));
    expect(messages.load("old")).not.toBeNull();
    messages.resetRetention();
    transactAfterCommit(db, (afterCommit) => messages.retain(afterCommit));
    expect(messages.load("old")).toBeNull();
  });
});
