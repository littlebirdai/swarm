import { describe, expect, test } from "bun:test";
import { addMessages } from "./messages";
import { makeFakeDb } from "./testDb";

function setup() {
  const db = makeFakeDb({
    users: [{ _id: "owner" }],
    conversations: [
      {
        _id: "conversation",
        user_id: "owner",
        is_private: true,
        agent_type: "codex",
        message_count: 0,
        updated_at: 1,
        status: "active",
        skip_title_generation: true,
      },
    ],
    file_changes: [],
  });
  const reads: string[] = [];
  const countedDb = {
    ...db,
    query: (table: string) => {
      reads.push(table);
      return db.query(table);
    },
  };
  const ctx = {
    db: countedDb,
    auth: { getUserIdentity: async () => ({ subject: "owner|session" }) },
    scheduler: { runAfter: async () => "scheduled" },
    storage: { getUrl: async () => null },
  };
  const write = (messages: Record<string, unknown>[]) =>
    (addMessages as any)._handler(ctx, {
      conversation_id: "conversation",
      messages,
    });
  return { db, reads, write };
}

const editCall = {
  id: "patch",
  name: "fileChange",
  input: JSON.stringify({ changes: "update: a.ts" }),
};
const editResult = {
  tool_use_id: "patch",
  content: "@@ -1 +1 @@\n-before\n+after",
};
const assistant = {
  role: "assistant",
  message_uuid: "turn",
  timestamp: 10,
  content: "Editing",
  tool_calls: [editCall],
  tool_results: [editResult],
};

describe("writeMessageBatch on rows it already stored", () => {
  test("a text-only update skips the image, file-change and tally work its tool data already did", async () => {
    const { db, reads, write } = setup();
    await write([assistant]);
    const fileChanges = db._tables.file_changes.map((row: any) => row._id);
    expect(fileChanges.length).toBeGreaterThan(0);
    reads.length = 0;
    await write([{ ...assistant, content: "Edited a.ts" }]);
    expect(db._tables.messages).toHaveLength(1);
    expect(db._tables.messages[0].content).toBe("Edited a.ts");
    expect(reads).not.toContain("file_changes");
    expect(reads).not.toContain("conversation_images");
    expect(db._tables.file_changes.map((row: any) => row._id)).toEqual(
      fileChanges,
    );
  });

  test("an update that changes the tool data still rewrites the file changes", async () => {
    const { reads, write } = setup();
    await write([assistant]);
    reads.length = 0;
    await write([
      {
        ...assistant,
        tool_results: [{ ...editResult, content: "@@ -1 +1 @@\n-a\n+b" }],
      },
    ]);
    expect(reads).toContain("file_changes");
  });

  test("the same uuid twice in one batch inserts once and applies the later line", async () => {
    const { db, write } = setup();
    const result = await write([
      { ...assistant, tool_calls: undefined, tool_results: undefined },
      {
        ...assistant,
        tool_calls: undefined,
        tool_results: undefined,
        content: "Second",
      },
    ]);
    expect(db._tables.messages).toHaveLength(1);
    expect(db._tables.messages[0].content).toBe("Second");
    expect(result.inserted).toBe(1);
    expect(result.ids).toEqual([
      db._tables.messages[0]._id,
      db._tables.messages[0]._id,
    ]);
  });

  test("a batch of stored and new uuids patches the stored rows and inserts the new ones in order", async () => {
    const { db, write } = setup();
    const line = (uuid: string, timestamp: number, content: string) => ({
      role: "assistant",
      message_uuid: uuid,
      timestamp,
      content,
    });
    await write([line("a", 1, "a1"), line("b", 2, "b1")]);
    const result = await write([
      line("b", 2, "b2"),
      line("c", 3, "c1"),
      line("a", 1, "a2"),
    ]);
    const byUuid = Object.fromEntries(
      db._tables.messages.map((row: any) => [row.message_uuid, row]),
    );
    expect(
      Object.fromEntries(
        Object.entries(byUuid).map(([uuid, row]: any) => [uuid, row.content]),
      ),
    ).toEqual({ a: "a2", b: "b2", c: "c1" });
    expect(result.inserted).toBe(1);
    expect(result.ids).toEqual([byUuid.b._id, byUuid.c._id, byUuid.a._id]);
  });
});
