import { describe, expect, test } from "bun:test";
import type { Id } from "./_generated/dataModel";
import { makeFakeDb } from "./testDb";
import {
  EXECUTION_PROTOCOL_CAPABILITIES,
  claimExecutionStartInDb,
  initializeFencedExecutionInDb,
  publishStartOutcomeInDb,
} from "./executionBindings";
import { writeAgentStatus } from "./lib/sessionStatusWriter";
import {
  isConversationExecutionHeld,
  sessionStartFields,
} from "./lib/sessionStarts";

const USER = "users_1" as Id<"users">;
const CONVERSATION = "conversations_1" as Id<"conversations">;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function world() {
  const db = makeFakeDb({
    users: [{ _id: USER, name: "Owner" }],
    conversations: [
      {
        _id: CONVERSATION,
        user_id: USER,
        agent_type: "codex",
        owner_device_id: "device-1",
        status: "active",
        updated_at: 1,
        message_count: 4,
      },
    ],
    managed_sessions: [
      {
        _id: "managed_sessions_1",
        session_id: "session-1",
        conversation_id: CONVERSATION,
        user_id: USER,
        pid: 1,
        started_at: 1,
        last_heartbeat: 1,
        agent_status: "starting",
        agent_status_updated_at: 1,
      },
    ],
    pending_messages: [],
    conversation_execution_heads: [],
    execution_bindings: [],
    execution_daemon_boots: [],
    delivery_attempts: [],
    run_event_cursors: [],
    run_turn_projections: [],
    session_heartbeats: [],
  });
  const ctx = { db };
  const claim = (now: number) =>
    claimExecutionStartInDb(ctx, USER, {
      conversationId: CONVERSATION,
      epoch: 1,
      ownerDeviceId: "device-1",
      daemonBootId: "boot-1",
      configurationRevision: 1,
      protocolVersion: 1,
      requiredCapabilities: [...EXECUTION_PROTOCOL_CAPABILITIES],
      proposedOperationId: "stable-operation",
      now,
    });
  const fail = (now: number) =>
    publishStartOutcomeInDb(ctx, USER, {
      conversationId: CONVERSATION,
      epoch: 1,
      ownerDeviceId: "device-1",
      daemonBootId: "boot-1",
      configurationRevision: 1,
      operationId: "stable-operation",
      failureCode: "AGENT_EXITED",
      failureMessage: "agent exited before its first turn",
      failureRetryable: true,
      outcome: "start-failed-before-effect",
      now,
    });
  const attempt = async (now: number) => {
    const result = await claim(now);
    if (result.state !== "claimed") return result.failure?.code as string;
    await fail(now);
    return "burned";
  };
  const conversation = () => db.get(CONVERSATION) as Promise<any>;
  const init = () =>
    initializeFencedExecutionInDb(ctx, USER, {
      conversationId: CONVERSATION,
      target: {
        requestedAgent: "codex" as const,
        transport: "app-server" as const,
        projectPath: "/work/project",
        configurationRevision: 1,
        model: "gpt-5",
        effort: "high",
        ownerDeviceId: "device-1",
        daemonBootId: "boot-1",
        requiredCapabilities: [...EXECUTION_PROTOCOL_CAPABILITIES],
        protocolVersion: 1,
      },
      now: 1,
    });
  return { db, ctx, claim, attempt, conversation, init };
}

describe("the server crash-loop start hold", () => {
  test("ten quick failures in ten minutes burn six starts, then hold and ask for a person", async () => {
    const w = world();
    await w.init();
    const outcomes: string[] = [];
    for (let i = 0; i < 10; i++)
      outcomes.push(await w.attempt(10 + i * MINUTE));
    expect(outcomes.filter((o) => o === "burned")).toHaveLength(6);
    expect(outcomes.slice(6)).toEqual(Array(4).fill("CRASH_LOOP_HOLD"));
    const conv = await w.conversation();
    expect(conv.thread_state_status).toBe("blocked");
    expect(conv.thread_state).toContain("Start held");
    expect(conv.start_hold.held_until).toBe(10 + 5 * MINUTE + 30 * MINUTE);
  });

  test("the hold steps 30 minutes, 2 hours, 8 hours, then stops for a person", async () => {
    const w = world();
    await w.init();
    let now = 10;
    for (let i = 0; i < 6; i++) await w.attempt((now += 1000));
    const waits: number[] = [];
    for (let level = 0; level < 3; level++) {
      const hold = (await w.conversation()).start_hold;
      waits.push(hold.held_until - now);
      expect(await w.attempt(hold.held_until - 1)).toBe("CRASH_LOOP_HOLD");
      now = hold.held_until;
      expect(await w.attempt(now)).toBe("burned");
    }
    expect(waits).toEqual([30 * MINUTE, 2 * HOUR, 8 * HOUR]);
    const stopped = (await w.conversation()).start_hold;
    expect(stopped.stopped).toBe(true);
    expect(await w.attempt(now + 1000 * HOUR)).toBe("CRASH_LOOP_HOLD");
  });

  test("failures slower than the window never hold", async () => {
    const w = world();
    await w.init();
    const outcomes: string[] = [];
    for (let i = 0; i < 12; i++)
      outcomes.push(await w.attempt(10 + i * (2 * MINUTE + 1)));
    expect(outcomes.every((o) => o === "burned")).toBe(true);
    expect((await w.conversation()).thread_state_status).toBeUndefined();
  });

  test("a completed turn clears the streak and the needs-input state", async () => {
    const w = world();
    await w.init();
    for (let i = 0; i < 6; i++) await w.attempt(10 + i * MINUTE);
    expect((await w.conversation()).start_hold.level).toBe(1);
    const session = await w.db.get("managed_sessions_1" as any);
    await writeAgentStatus(
      w.ctx as any,
      session as any,
      {
        conversation_id: CONVERSATION,
        agent_status: "idle",
        client_ts: 50 * MINUTE,
        turn_completed_at: 50 * MINUTE,
      },
      await w.conversation(),
    );
    const conv = await w.conversation();
    expect(conv.start_hold).toBeUndefined();
    expect(conv.thread_state_status).toBeUndefined();
  });

  test("a replayed failure report settles the failure once", async () => {
    const w = world();
    await w.init();
    expect((await w.claim(10)).state).toBe("claimed");
    let settled = 0;
    const replay = () =>
      publishStartOutcomeInDb(w.ctx, USER, {
        conversationId: CONVERSATION,
        epoch: 1,
        ownerDeviceId: "device-1",
        daemonBootId: "boot-1",
        configurationRevision: 1,
        operationId: "stable-operation",
        failureCode: "AGENT_EXITED",
        failureMessage: "agent exited before its first turn",
        failureRetryable: true,
        outcome: "start-failed-before-effect",
        now: 20,
        onRecorded: async () => {
          settled++;
        },
      });
    expect(await replay()).toEqual({ accepted: true });
    expect(await replay()).toEqual({ accepted: true });
    expect(settled).toBe(1);
    expect((await w.conversation()).start_hold.failures).toHaveLength(1);
  });

  test("a held conversation is marked held for the daemon work feed", async () => {
    const conv = { _id: CONVERSATION, user_id: USER, started_at: 1 } as any;
    expect(isConversationExecutionHeld(conv)).toBe(false);
    expect(sessionStartFields(conv).execution_held).toBeUndefined();
    const held = [
      { ...conv, start_hold: { failures: [], level: 1, recheck_at: 5 } },
      { ...conv, start_hold: { failures: [], level: 4, stopped: true } },
      { ...conv, shared_blocker_id: "session_decisions_1" },
    ];
    for (const row of held) {
      expect(isConversationExecutionHeld(row)).toBe(true);
      expect(sessionStartFields(row).execution_held).toBe(true);
    }
    expect(
      isConversationExecutionHeld({
        ...conv,
        start_hold: { failures: [1, 2], level: 0 },
      }),
    ).toBe(false);
  });
});
