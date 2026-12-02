import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { addMessage, addMessages } from "./messages";
import { setSessionError } from "./conversationStatus";

const USER = "users_owner" as any;
const CONVERSATION = "conversations_safety" as any;
const ERROR =
  "This request was blocked by our safety systems. Reason: Potentially unintended activity.";
const BANNER = `Safety stop: misalignment_policy_violation · ${ERROR}`;

function setup() {
  const db = makeFakeDb({
    users: [{ _id: USER }],
    conversations: [
      {
        _id: CONVERSATION,
        user_id: USER,
        agent_type: "codex",
        owner_device_id: "device",
        message_count: 0,
        updated_at: 1,
        status: "active",
        skip_title_generation: true,
      },
    ],
    messages: [],
    pending_messages: [],
  });
  return {
    db,
    auth: { getUserIdentity: async () => ({ subject: `${USER}|session` }) },
    scheduler: { runAfter: async () => "scheduled" },
    storage: { getUrl: async () => null },
  } as any;
}

async function ingest(ctx: any, batch: boolean, messages: any[]) {
  if (batch)
    return (addMessages as any)._handler(ctx, {
      conversation_id: CONVERSATION,
      messages,
    });
  for (const message of messages)
    await (addMessage as any)._handler(ctx, {
      conversation_id: CONVERSATION,
      ...message,
    });
}

describe("safety stop survives transcript ingestion and delivery recovery", () => {
  for (const batch of [false, true]) {
    test(`${batch ? "batch" : "single"} ingestion preserves the first stop through later traffic`, async () => {
      const ctx = setup();
      await ingest(ctx, batch, [
        {
          role: "assistant",
          content: BANNER,
          timestamp: 10,
          message_uuid: "first",
        },
      ]);
      await ingest(ctx, batch, [
        {
          role: "user",
          content:
            '<session-message from="peer">Status update</session-message>',
          timestamp: 20,
        },
        {
          role: "assistant",
          content: "API Error: 500 temporary failure",
          timestamp: 30,
        },
        {
          role: "assistant",
          content: BANNER,
          timestamp: 40,
          message_uuid: "second",
        },
        { role: "user", content: "Are you finished?", timestamp: 50 },
      ]);
      expect(await ctx.db.get(CONVERSATION)).toMatchObject({
        pending_api_error: true,
        pending_api_error_kind: "safety",
        pending_api_error_at: 10,
        session_error: BANNER,
      });
      expect(
        ctx.db._tables.messages.find((row: any) => row.message_uuid === "first")
          ?.content,
      ).toBe(BANNER);
    });
  }

  test("a safety failure followed by input within one batch still blocks delivery", async () => {
    const ctx = setup();
    await ingest(ctx, true, [
      { role: "assistant", content: BANNER, timestamp: 10 },
      { role: "user", content: "Follow-up", timestamp: 20 },
    ]);
    expect(await ctx.db.get(CONVERSATION)).toMatchObject({
      pending_api_error_kind: "safety",
      pending_api_error_at: 10,
    });
  });

  test("the failed-turn error blocks immediately and cannot be cleared or replaced by ordinary writes", async () => {
    const ctx = setup();
    ctx.db._tables.managed_sessions = [
      { conversation_id: CONVERSATION, last_heartbeat: Date.now() },
    ];
    await (setSessionError as any)._handler(ctx, {
      conversation_id: CONVERSATION,
      error: ERROR,
    });
    const first = { ...(await ctx.db.get(CONVERSATION)) };
    for (const error of [undefined, "No local checkout", ERROR]) {
      await (setSessionError as any)._handler(ctx, {
        conversation_id: CONVERSATION,
        error,
        force: true,
      });
    }
    expect(await ctx.db.get(CONVERSATION)).toEqual(first);
    expect(first).toMatchObject({
      pending_api_error_kind: "safety",
      session_error: ERROR,
    });
  });

  test("ordinary transient errors still clear when a real turn arrives", async () => {
    const ctx = setup();
    await ingest(ctx, true, [
      {
        role: "assistant",
        content: "API Error: 500 temporary failure",
        timestamp: 10,
      },
    ]);
    // Claude Code writes the banner once its retries are spent, so the row parks as blocked.
    expect(await ctx.db.get(CONVERSATION)).toMatchObject({
      pending_api_error: true,
      pending_api_error_kind: "fatal",
      pending_api_error_at: 10,
    });
    await ingest(ctx, true, [
      { role: "user", content: "Continue", timestamp: 20 },
    ]);
    expect((await ctx.db.get(CONVERSATION)).pending_api_error).toBe(false);
  });
});
