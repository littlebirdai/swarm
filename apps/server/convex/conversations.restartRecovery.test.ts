import { describe, expect, test } from "bun:test";
import {
  resolveRestartTarget,
  enqueueKillAndResume,
} from "./lib/sessionRestartHelpers";
import { restartSession } from "./sessionRestart";
import { deleteConversationBySessionIdCore } from "./cleanup";
import { makeFakeDb } from "./testDb";
import { fencedSeed } from "../test-helpers/fenced-conversation.testkit";

// Kill & restart must work even when the conversation row was deleted
// server-side while clients keep a cached ghost (ct-36973): the restart
// resolves a live twin bound to the same session_id, or recreates a row, so
// the daemon command chain always has something to bind to.

const USER = "users_me" as any;
const OTHER = "users_other" as any;

function ctxWith(tables: Record<string, any[]>) {
  return {
    db: makeFakeDb({
      devices: [
        {
          _id: "devices_restart-mac",
          user_id: USER,
          device_id: "restart-mac",
          last_seen: Date.now(),
        },
      ],
      ...tables,
    }),
  } as any;
}

function fencedCtxWith(tables: Record<string, any[]>) {
  return ctxWith(
    fencedSeed(
      { daemon_commands: [], pending_messages: [], ...tables },
      { baton: true, ownerDeviceId: "restart-mac" },
    ),
  );
}

function headOf(ctx: any, conversationId: string) {
  return ctx.db._tables.conversation_execution_heads.find(
    (head: any) => head.conversation_id === conversationId,
  );
}

describe("resolveRestartTarget", () => {
  test("live owned conversation passes through untouched", async () => {
    const ctx = ctxWith({
      conversations: [
        {
          _id: "conversations_1",
          user_id: USER,
          session_id: "s1",
          updated_at: 5,
        },
      ],
    });
    const { conv, restored } = await resolveRestartTarget(
      ctx,
      USER,
      "conversations_1" as any,
      {},
    );
    expect(String(conv._id)).toBe("conversations_1");
    expect(restored).toBe(false);
    expect(ctx.db._patched.length).toBe(0);
  });

  test("resolving a killed target returns a revive patch and leaves it killed", async () => {
    const ctx = ctxWith({
      conversations: [
        {
          _id: "conversations_1",
          user_id: USER,
          session_id: "s1",
          updated_at: 5,
          status: "completed",
          inbox_killed_at: 222,
          inbox_dismissed_at: 222,
          inbox_stashed_at: 111,
        },
      ],
    });
    const { conv, restored, revive } = await resolveRestartTarget(
      ctx,
      USER,
      "conversations_1" as any,
      {},
    );
    expect(restored).toBe(false);
    expect(conv.status).toBe("completed");
    expect(conv.inbox_killed_at).toBe(222);
    expect(revive).toEqual({
      status: "active",
      inbox_killed_at: undefined,
      inbox_dismissed_at: undefined,
      inbox_stashed_at: undefined,
    });
    expect(ctx.db._patched).toEqual([]);
  });

  // A revival is a revival: undismiss re-arms the schedules the kill canceled,
  // so Restart must too — otherwise the more common gesture silently leaves the
  // session's standing loops dead forever.
  test("restarting a killed session re-arms the triggers its kill canceled", async () => {
    const ctx = fencedCtxWith({
      conversations: [
        {
          _id: "conversations_1",
          user_id: USER,
          session_id: "s1",
          status: "completed",
          inbox_dismissed_at: 222,
          inbox_killed_at: 222,
        },
      ],
      agent_tasks: [
        {
          _id: "t_killed",
          user_id: USER,
          status: "completed",
          canceled_on_kill_at: 222,
          originating_conversation_id: "conversations_1",
          schedule_type: "recurring",
          interval_ms: 3600000,
        },
        // A schedule that finished on its own stays finished — only the kill's
        // own casualties come back.
        {
          _id: "t_natural",
          user_id: USER,
          status: "completed",
          originating_conversation_id: "conversations_1",
        },
      ],
    });
    const target = await resolveRestartTarget(
      ctx,
      USER,
      "conversations_1" as any,
      {},
    );
    await enqueueKillAndResume(ctx, USER, target.conv, target);
    const task = (id: string) =>
      ctx.db._tables.agent_tasks.find((t: any) => t._id === id)!;
    expect(task("t_killed").status).not.toBe("completed");
    expect(task("t_killed").canceled_on_kill_at).toBeUndefined();
    expect(task("t_natural").status).toBe("completed");
  });

  test("resolving a stashed session returns only the unstash patch", async () => {
    const ctx = ctxWith({
      conversations: [
        {
          _id: "conversations_1",
          user_id: USER,
          session_id: "s1",
          status: "active",
          inbox_stashed_at: 111,
        },
      ],
    });
    const { conv, revive } = await resolveRestartTarget(
      ctx,
      USER,
      "conversations_1" as any,
      {},
    );
    expect(conv.inbox_stashed_at).toBe(111);
    expect(revive).toEqual({ inbox_stashed_at: undefined });
    expect(conv.status).toBe("active");
  });

  test("live conversation owned by someone else throws", async () => {
    const ctx = ctxWith({
      conversations: [
        { _id: "conversations_1", user_id: OTHER, session_id: "s1" },
      ],
    });
    await expect(
      resolveRestartTarget(ctx, USER, "conversations_1" as any, {}),
    ).rejects.toThrow("Not authorized");
  });

  test("live conversation run by another user but second-party-owned by caller resolves", async () => {
    // Same rule as dispatch sendMessage/resumeSession: an owned session (e.g.
    // Mr-Bot-run, assigned to this user) restarts from the owner's inbox.
    const ctx = ctxWith({
      conversations: [
        {
          _id: "conversations_1",
          user_id: OTHER,
          owner_user_id: USER,
          session_id: "s1",
        },
      ],
    });
    const { conv, restored } = await resolveRestartTarget(
      ctx,
      USER,
      "conversations_1" as any,
      {},
    );
    expect(String(conv._id)).toBe("conversations_1");
    expect(restored).toBe(false);
  });

  test("ghost without session context and no recovery source throws conversation_deleted", async () => {
    const ctx = ctxWith({ conversations: [], managed_sessions: [] });
    await expect(
      resolveRestartTarget(ctx, USER, "conversations_gone" as any, {}),
    ).rejects.toThrow("conversation_deleted");
  });

  test("ghost without client context recovers the session from managed_sessions (old prod clients)", async () => {
    const ctx = ctxWith({
      conversations: [
        {
          _id: "conversations_twin",
          user_id: USER,
          session_id: "s-recovered",
          updated_at: 10,
        },
      ],
      managed_sessions: [
        {
          _id: "managed_sessions_1",
          user_id: USER,
          conversation_id: "conversations_gone",
          session_id: "s-stale",
          last_heartbeat: 100,
        },
        {
          _id: "managed_sessions_2",
          user_id: USER,
          conversation_id: "conversations_gone",
          session_id: "s-recovered",
          last_heartbeat: 200,
        },
        {
          _id: "managed_sessions_3",
          user_id: OTHER,
          conversation_id: "conversations_gone",
          session_id: "s-foreign",
          last_heartbeat: 999,
        },
      ],
    });
    const { conv, restored } = await resolveRestartTarget(
      ctx,
      USER,
      "conversations_gone" as any,
      {},
    );
    expect(restored).toBe(true);
    expect(String(conv._id)).toBe("conversations_twin");
  });

  test("ghost without client context recovers via a prior restore's tombstone", async () => {
    const ctx = ctxWith({
      conversations: [
        {
          _id: "conversations_twin",
          user_id: USER,
          session_id: "s1",
          updated_at: 10,
          restored_from_conversation_id: "conversations_gone",
        },
      ],
      managed_sessions: [],
    });
    const { conv, restored } = await resolveRestartTarget(
      ctx,
      USER,
      "conversations_gone" as any,
      {},
    );
    expect(restored).toBe(true);
    expect(String(conv._id)).toBe("conversations_twin");
  });

  test("the twin revive patch carries a tombstone for stale links", async () => {
    const ctx = ctxWith({
      conversations: [
        {
          _id: "conversations_twin",
          user_id: USER,
          session_id: "s1",
          updated_at: 10,
        },
      ],
    });
    const { conv, revive } = await resolveRestartTarget(
      ctx,
      USER,
      "conversations_gone" as any,
      { session_id: "s1" },
    );
    expect(conv.restored_from_conversation_id).toBeUndefined();
    expect(revive.restored_from_conversation_id).toBe("conversations_gone");
  });

  test("recreating stamps the tombstone on the new row too", async () => {
    const ctx = ctxWith({ conversations: [], directory_team_mappings: [] });
    const { conv } = await resolveRestartTarget(
      ctx,
      USER,
      "conversations_gone" as any,
      { session_id: "s1" },
    );
    expect(conv.restored_from_conversation_id).toBe("conversations_gone");
  });

  test("ghost with a live twin targets the twin and resurfaces it", async () => {
    const ctx = ctxWith({
      conversations: [
        {
          _id: "conversations_twin",
          user_id: USER,
          session_id: "s1",
          updated_at: 10,
          status: "completed",
          inbox_dismissed_at: 123,
        },
      ],
    });
    const { conv, restored, revive } = await resolveRestartTarget(
      ctx,
      USER,
      "conversations_gone" as any,
      { session_id: "s1" },
    );
    expect(String(conv._id)).toBe("conversations_twin");
    expect(restored).toBe(true);
    expect(conv.status).toBe("completed");
    expect(conv.inbox_dismissed_at).toBe(123);
    expect(revive).toMatchObject({
      status: "active",
      inbox_dismissed_at: undefined,
    });
  });

  test("multiple twins: picks the NEWEST by updated_at, never creation order", async () => {
    // Regression for the .first() foot-gun: by_session_id creation order
    // resolved to the oldest twin — cleanup once deleted a live original that
    // way. Restart must bind to the most recently active row instead.
    const ctx = ctxWith({
      conversations: [
        {
          _id: "conversations_old",
          user_id: USER,
          session_id: "s1",
          updated_at: 10,
        },
        {
          _id: "conversations_new",
          user_id: USER,
          session_id: "s1",
          updated_at: 99,
        },
        {
          _id: "conversations_other",
          user_id: OTHER,
          session_id: "s1",
          updated_at: 200,
        },
      ],
    });
    const { conv } = await resolveRestartTarget(
      ctx,
      USER,
      "conversations_gone" as any,
      { session_id: "s1" },
    );
    expect(String(conv._id)).toBe("conversations_new");
  });

  test("ghost with no twin recreates a minimal row from the cached context", async () => {
    const ctx = ctxWith({ conversations: [], directory_team_mappings: [] });
    const { conv, restored } = await resolveRestartTarget(
      ctx,
      USER,
      "conversations_gone" as any,
      {
        session_id: "s1",
        project_path: "/Users/me/src/proj",
        agent_type: "codex",
        title: "Restored work",
      },
    );
    expect(restored).toBe(true);
    expect(conv.session_id).toBe("s1");
    expect(conv.project_path).toBe("/Users/me/src/proj");
    expect(conv.agent_type).toBe("codex");
    expect(conv.title).toBe("Restored work");
    expect(conv.status).toBe("active");
    expect(conv.short_id).toBe(String(conv._id).slice(0, 7));
  });

  test("unknown agent_type in cached context falls back to claude_code", async () => {
    const ctx = ctxWith({ conversations: [], directory_team_mappings: [] });
    const { conv } = await resolveRestartTarget(
      ctx,
      USER,
      "conversations_gone" as any,
      {
        session_id: "s1",
        agent_type: "weird",
      },
    );
    expect(conv.agent_type).toBe("claude_code");
  });

  test("recreated row preserves every first-class client (opencode no longer restamped claude_code)", async () => {
    for (const agent of [
      "opencode",
      "pi",
      "cursor",
      "gemini",
      "codex",
    ] as const) {
      const ctx = ctxWith({ conversations: [], directory_team_mappings: [] });
      const { conv } = await resolveRestartTarget(
        ctx,
        USER,
        "conversations_gone" as any,
        {
          session_id: "s1",
          agent_type: agent,
        },
      );
      expect(conv.agent_type).toBe(agent);
    }
    // claude_code and cowork normalize to claude_code
    for (const agent of ["claude_code", "cowork"]) {
      const ctx = ctxWith({ conversations: [], directory_team_mappings: [] });
      const { conv } = await resolveRestartTarget(
        ctx,
        USER,
        "conversations_gone" as any,
        {
          session_id: "s1",
          agent_type: agent,
        },
      );
      expect(conv.agent_type).toBe("claude_code");
    }
  });
});

describe("enqueueKillAndResume", () => {
  const conv = {
    _id: "conversations_1" as any,
    user_id: USER,
    session_id: "sess-uuid",
    project_path: "/Users/me/src/proj",
    agent_type: "codex",
  };

  test("a fenced restart reopens the owned run and writes no daemon command", async () => {
    const ctx = fencedCtxWith({ conversations: [{ ...conv }] });
    const fenced = await ctx.db.get(conv._id);
    const result = await enqueueKillAndResume(ctx, USER, fenced);
    expect(result).toMatchObject({
      fenced: true,
      owned: { outcome: "resumed", epoch: 1 },
    });
    expect(headOf(ctx, conv._id)).toMatchObject({
      restart_generation: 1,
      resume_generation: 1,
    });
    expect(ctx.db._tables.daemon_commands).toEqual([]);
  });

  test.each([
    ["switchAgent", { switchAgent: true }],
    ["model", { model: "gpt-5.1" }],
    ["effort", { effort: "high" }],
  ] as const)(
    "a fenced restart refuses the legacy %s option",
    async (_name, opts) => {
      const ctx = fencedCtxWith({ conversations: [{ ...conv }] });
      const fenced = await ctx.db.get(conv._id);
      await expect(
        enqueueKillAndResume(ctx, USER, fenced, opts),
      ).rejects.toThrow("do not support legacy switchAgent, model, or effort");
      expect(headOf(ctx, conv._id).restart_generation).toBeUndefined();
      expect(ctx.db._tables.daemon_commands).toEqual([]);
    },
  );
});

describe("deleteConversationBySessionIdCore", () => {
  test("refuses to guess between twins without an explicit conversation_id", async () => {
    const ctx = ctxWith({
      conversations: [
        {
          _id: "conversations_orig",
          session_id: "s1",
          title: "Original",
          message_count: 155,
        },
        {
          _id: "conversations_mint",
          session_id: "s1",
          title: "Mint",
          message_count: 3,
        },
      ],
      messages: [],
    });
    const res: any = await deleteConversationBySessionIdCore(ctx, {
      session_id: "s1",
    });
    expect(res.ambiguous).toBe(true);
    expect(res.candidates.length).toBe(2);
    expect(ctx.db._deleted.length).toBe(0);
  });

  test("deletes exactly the explicitly chosen twin", async () => {
    const ctx = ctxWith({
      conversations: [
        { _id: "conversations_orig", session_id: "s1", title: "Original" },
        { _id: "conversations_mint", session_id: "s1", title: "Mint" },
      ],
      messages: [],
    });
    const res: any = await deleteConversationBySessionIdCore(ctx, {
      session_id: "s1",
      conversation_id: "conversations_mint",
    });
    expect(res.done).toBe(true);
    expect(ctx.db._deleted).toEqual(["conversations_mint"]);
  });

  test("single match still deletes without disambiguation", async () => {
    const ctx = ctxWith({
      conversations: [{ _id: "conversations_only", session_id: "s1" }],
      messages: [],
    });
    const res: any = await deleteConversationBySessionIdCore(ctx, {
      session_id: "s1",
    });
    expect(res.done).toBe(true);
    expect(ctx.db._deleted).toEqual(["conversations_only"]);
  });
});

// A restart from the web store carries its request id onto the resume, the
// command whose outcome IS the restart's; the outbox replaying the same
// dispatch queues nothing, and a click that joins a resume already queued
// still binds its id, so the row it painted settles.
describe("restart request ids", () => {
  const auth = { getUserIdentity: async () => ({ subject: `${USER}|s` }) };
  const conv = {
    _id: "conversations_1",
    user_id: USER,
    session_id: "s1",
    agent_type: "codex",
    updated_at: 5,
  };

  test("a repeated click with the same request id restarts once and answers with the first receipt", async () => {
    const ctx = { ...fencedCtxWith({ conversations: [conv] }), auth };
    const run = () =>
      (restartSession as any)._handler(ctx, {
        conversation_id: "conversations_1",
        request_id: "restart-1",
      });
    expect(await run()).toMatchObject({ conversation_id: "conversations_1" });
    await run();
    const head = headOf(ctx, "conversations_1");
    expect(head.restart_generation).toBe(1);
    expect(head.restart_request_ids).toMatchObject([
      {
        request_id: "restart-1",
        result: { conversation_id: "conversations_1", outcome: "resumed" },
      },
    ]);
    expect(ctx.db._tables.daemon_commands).toEqual([]);
  });
});
