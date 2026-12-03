import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createMobileCache, NO_COLLECTION_RULES } from "./sqlite-cache";

const CONVEX_ID = "j57abcdefghijklmnopqrstuvwxyz012";

const rules = {
  ...NO_COLLECTION_RULES,
  collectionKeys: new Set(["tasks"]),
  metaKeys: new Set(["theme"]),
};

describe("mobile sqlite cache", () => {
  test("a new connection paints the rows the last one wrote", () => {
    const db = new Database(":memory:");
    const cache = createMobileCache(db, rules);
    const task = { _id: CONVEX_ID, title: "Ship", updated_at: 5 };
    cache.write(
      [
        { op: "add", path: ["tasks", CONVEX_ID], value: task },
        { op: "replace", path: ["theme"], value: "dark" },
      ],
      { tasks: { [CONVEX_ID]: task }, theme: "dark" },
    );
    expect(createMobileCache(db, rules).load(undefined, {})).toEqual({
      theme: "dark",
      tasks: { [CONVEX_ID]: task },
    });
  });

  test("keeps a conversation tail and the navigator list", () => {
    const db = new Database(":memory:");
    const cache = createMobileCache(db, rules);
    cache.writeConversation(
      "c1",
      [{ _id: "m1", timestamp: 7, content: "hi" }],
      { cursor: "p" },
    );
    cache.writeUserMessages("c1", [{ _id: "u1" }]);
    expect(createMobileCache(db, rules).loadConversation("c1")).toEqual({
      messages: [{ _id: "m1", timestamp: 7, content: "hi" }],
      pagination: { cursor: "p" },
      latestTimestamp: 7,
      userMessages: [{ _id: "u1" }],
    });
    cache.deleteConversations(["c1"]);
    expect(cache.loadConversation("c1")).toBeNull();
  });

  test("stores meta values outside a store write", () => {
    const db = new Database(":memory:");
    const cache = createMobileCache(db, rules);
    cache.setMeta("theme", "light");
    expect(cache.getMeta("theme")).toBe("light");
    cache.setMeta("theme", undefined);
    expect(cache.getMeta("theme")).toBeUndefined();
  });
});
