import { fencedSeed } from "../test-helpers/fenced-conversation.testkit";
import {
  ownedBootRow,
  remoteLaunchDevice,
} from "../test-helpers/execution-boot.testkit";
import { describe, expect, test } from "bun:test";
import { consumeStableContextSpool } from "./lib/conversationHelpers";
import { enqueueStartSession } from "./devices";
import { makeFakeDb } from "./testDb";

const USER = "users_1" as any;

function spoolRow(overrides: Record<string, any> = {}) {
  return {
    _id: "stable_context_spool_1",
    user_id: USER,
    session_id: "uuid-real",
    data: JSON.stringify({ mode: "team", injected_at: 123, items: [] }),
    created_at: Date.now(),
    ...overrides,
  };
}

describe("consumeStableContextSpool", () => {
  test("attaches a parked record to the conversation and deletes the spool row", async () => {
    const db = makeFakeDb(
      fencedSeed({
        conversations: [
          { _id: "conversations_1", user_id: USER, session_id: "uuid-real" },
        ],
        stable_context_spool: [spoolRow()],
        conversation_context: [],
      }),
    );

    await consumeStableContextSpool(
      { db },
      USER,
      "uuid-real",
      "conversations_1" as any,
    );

    // The record lives on the conversation_context side row, not the hot doc.
    expect(db._tables.conversation_context).toHaveLength(1);
    expect(db._tables.conversation_context[0].conversation_id).toBe(
      "conversations_1",
    );
    expect(db._tables.conversation_context[0].stable_context).toContain(
      '"mode":"team"',
    );
    expect(db._tables.conversations[0].stable_context).toBeUndefined();
    expect(db._tables.stable_context_spool).toHaveLength(0);
  });

  test("never clobbers a record already on the conversation", async () => {
    const db = makeFakeDb(
      fencedSeed({
        conversations: [
          {
            _id: "conversations_1",
            user_id: USER,
            session_id: "uuid-real",
            stable_context: "existing",
          },
        ],
        stable_context_spool: [spoolRow()],
        conversation_context: [],
      }),
    );

    await consumeStableContextSpool(
      { db },
      USER,
      "uuid-real",
      "conversations_1" as any,
    );

    expect(db._tables.conversations[0].stable_context).toBe("existing");
    expect(db._tables.conversation_context).toHaveLength(0);
    // Consumed regardless — the spool is transient.
    expect(db._tables.stable_context_spool).toHaveLength(0);
  });

  test("no-op when nothing is spooled for the session", async () => {
    const db = makeFakeDb(
      fencedSeed({
        conversations: [
          { _id: "conversations_1", user_id: USER, session_id: "uuid-real" },
        ],
        stable_context_spool: [spoolRow({ session_id: "some-other-session" })],
        conversation_context: [],
      }),
    );

    await consumeStableContextSpool(
      { db },
      USER,
      "uuid-real",
      "conversations_1" as any,
    );

    expect(db._tables.conversations[0].stable_context).toBeUndefined();
    expect(db._tables.conversation_context).toHaveLength(0);
    expect(db._tables.stable_context_spool).toHaveLength(1);
  });
});

describe("enqueueStartSession stable-context prefs", () => {
  test("stable prefs ride the owned binding; omitted when unset", async () => {
    const db = makeFakeDb({
      conversations: [
        {
          _id: "conversations_1",
          user_id: USER,
          session_id: "stub",
          agent_type: "claude_code",
        },
        {
          _id: "conversations_2",
          user_id: USER,
          session_id: "stub-2",
          agent_type: "claude_code",
        },
      ],
      devices: [remoteLaunchDevice(USER)],
      execution_daemon_boots: [ownedBootRow(USER)],
      daemon_commands: [],
    });

    await enqueueStartSession({ db }, USER, {
      conversationId: "conversations_1" as any,
      agentType: "claude",
      projectPath: "/tmp/p",
      stableMode: "off",
      stableExclude: ["jx7aaaa", "jx7bbbb"],
    });
    await enqueueStartSession({ db }, USER, {
      conversationId: "conversations_2" as any,
      agentType: "claude",
      projectPath: "/tmp/p",
    });
    const binding = (id: string) =>
      db._tables.execution_bindings.find(
        (row: any) => row.conversation_id === id,
      );
    expect(db._tables.daemon_commands).toEqual([]);
    expect(binding("conversations_1").isolation).toMatchObject({
      stable_mode: "off",
      stable_exclude: ["jx7aaaa", "jx7bbbb"],
    });
    expect(binding("conversations_2").isolation).toBeUndefined();
  });
});
