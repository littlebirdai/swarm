import { describe, expect, test } from "bun:test";
import {
  getConversationPendingMessage,
  applyStuckMessages,
  DEAD_SESSION_REVIVES_PER_PASS,
  retryPendingMessageForUser,
} from "./pendingMessages";
import { updateAgentStatus } from "./managedSessions";
import { makeFakeDb } from "./testDb";

// A machine message refused because the terminal waits for a human is HELD:
// re-pended without spending a retry, with the reason stamped for the sender's
// card. And an observed working status acks only a row whose paste the daemon
// verified — the pre-paste "injected" mark alone proves nothing. Both halves
// of the 49-minute stranded cast send on 2026-09-08.

const USER = "users_hold" as any;
const CONVERSATION = "conversations_hold" as any;

function setup(row: Record<string, unknown> = {}) {
  const db = makeFakeDb({
    users: [{ _id: USER }],
    conversations: [
      {
        _id: CONVERSATION,
        user_id: USER,
        owner_device_id: "device",
        status: "active",
        has_pending_messages: true,
      },
    ],
    managed_sessions: [
      {
        _id: "managed",
        user_id: USER,
        conversation_id: CONVERSATION,
        session_id: "session",
        agent_status: "idle",
        agent_status_updated_at: 100,
        last_heartbeat: 100,
      },
    ],
    pending_messages: [
      {
        _id: "message",
        conversation_id: CONVERSATION,
        from_user_id: USER,
        owner_user_id: USER,
        content: '<session-message from="jxsrc01">\nhello\n</session-message>',
        status: "injected",
        retry_count: 3,
        created_at: 1,
        ...row,
      },
    ],
  });
  const ctx = {
    db,
    auth: { getUserIdentity: async () => ({ subject: `${USER}|session` }) },
    scheduler: { runAfter: async () => "scheduled" },
  } as any;
  return { db, ctx, row: () => db._tables.pending_messages[0] };
}

describe("hold for a human prompt", () => {
  test("the sender's card can read the hold reason", async () => {
    const f = setup({
      status: "pending",
      delivery_disposition_reason: "waiting for a human answer in the terminal",
    });
    const status = await (getConversationPendingMessage as any)._handler(
      f.ctx,
      { conversation_id: CONVERSATION },
    );
    expect(status?.hold_reason).toBe(
      "waiting for a human answer in the terminal",
    );
  });

  test("Send anyway clears the hold and marks the row to go past the dialog check", async () => {
    const f = setup({
      status: "pending",
      delivery_disposition_reason: "waiting for a human answer in the terminal",
      delivery_hold_screen: "❯ 1. Yes",
    });
    expect(
      await retryPendingMessageForUser(f.ctx, USER, CONVERSATION, {
        messageId: "message",
        force: true,
      }),
    ).toBe("pending");
    expect(f.row().delivery_force).toBe(true);
    expect(f.row().delivery_disposition_reason).toBeUndefined();
    expect(f.row().delivery_hold_screen).toBeUndefined();
  });

  test("a dialog hold is dropped once no daemon serves the session, and kept while one does", async () => {
    const held = {
      status: "pending",
      delivery_disposition_reason: "waiting for a human answer in the terminal",
      delivery_hold_screen: "❯ 1. Yes",
    };
    const live = setup(held);
    await (applyStuckMessages as any)._handler(live.ctx, {
      ids: [live.row()._id],
      now: 110,
      deadRevivesRemaining: DEAD_SESSION_REVIVES_PER_PASS,
      allowHostedWake: true,
    });
    expect(live.row().delivery_disposition_reason).toBe(
      "waiting for a human answer in the terminal",
    );

    const offline = setup(held);
    await (applyStuckMessages as any)._handler(offline.ctx, {
      ids: [offline.row()._id],
      now: 100 + 60 * 60_000,
      deadRevivesRemaining: DEAD_SESSION_REVIVES_PER_PASS,
      allowHostedWake: true,
    });
    expect(offline.row().status).toBe("pending");
    expect(offline.row().delivery_disposition_reason).toBeUndefined();
    expect(offline.row().delivery_hold_screen).toBeUndefined();
  });
});

describe("paste verification and the status ack", () => {
  test("an observed working status leaves a pre-paste mark alone and acks a verified paste", async () => {
    const unverified = setup();
    await (updateAgentStatus as any)._handler(unverified.ctx, {
      conversation_id: CONVERSATION,
      agent_status: "working",
      client_ts: 200,
    });
    expect(unverified.row().status).toBe("injected");
    expect(unverified.db._tables.conversations[0].has_pending_messages).toBe(
      true,
    );

    const verified = setup({ paste_verified_at: 150 });
    await (updateAgentStatus as any)._handler(verified.ctx, {
      conversation_id: CONVERSATION,
      agent_status: "working",
      client_ts: 200,
    });
    expect(verified.row().status).toBe("delivered");
    expect(typeof verified.row().delivered_at).toBe("number");
    expect(verified.db._tables.conversations[0].has_pending_messages).toBe(
      false,
    );
  });
});
