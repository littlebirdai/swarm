import { describe, expect, spyOn, test } from "bun:test";
import { setSessionError } from "./conversationStatus";
import { switchSessionAgent } from "./sessionControl";
import { makeFakeDb } from "./testDb";
import { ownedBootRow } from "../test-helpers/execution-boot.testkit";
import { fencedSeed } from "../test-helpers/fenced-conversation.testkit";

const USER = "users_owner";
const CONV = "conversations_switch";
const DEVICE = "switch-device";

function ctxFor(db: ReturnType<typeof makeFakeDb>) {
  return {
    auth: {
      getUserIdentity: async () => ({ subject: `${USER}|session` }),
    },
    db,
  };
}

function seedConv(extra: Record<string, unknown> = {}) {
  return makeFakeDb(
    fencedSeed(
      {
        conversations: [
          {
            _id: CONV,
            user_id: USER,
            session_id: "sess-claude-1",
            owner_device_id: DEVICE,
            agent_type: "claude_code",
            project_path: "/repo",
            git_root: "/repo",
            message_count: 4,
            status: "active",
            updated_at: 1,
            model: "claude-sonnet-4-6",
          },
        ],
        messages: [],
        pending_messages: [],
        daemon_commands: [],
        devices: [
          {
            _id: "devices_switch",
            device_id: DEVICE,
            user_id: USER,
            last_seen: Date.now(),
          },
        ],
        execution_daemon_boots: [
          ownedBootRow(USER, DEVICE, ["claude", "codex", "grok"]),
        ],
        ...extra,
      },
      { baton: true, daemonBootId: `${DEVICE}-boot` },
    ),
  );
}

function successorOf(db: ReturnType<typeof makeFakeDb>) {
  return db._tables.conversation_execution_heads.find(
    (head: any) => head.conversation_id === CONV,
  ).successor_intent;
}

function switchTo(
  db: ReturnType<typeof makeFakeDb>,
  args: Record<string, unknown>,
) {
  return (switchSessionAgent as any)._handler(ctxFor(db), {
    conversation_id: CONV,
    ...args,
  });
}

describe("switchSessionAgent", () => {
  test("records a successor run for the new agent on the same conversation and writes no daemon command", async () => {
    const db = seedConv();
    const result = await switchTo(db, { agent_type: "codex" });
    expect(result).toMatchObject({ conversation_id: CONV, switched: true });
    expect(successorOf(db)).toMatchObject({
      kind: "restart",
      requested_agent: "codex",
      owner_device_id: DEVICE,
      expected_current_epoch: 1,
      status: "pending",
    });
    expect(db._tables.conversations).toHaveLength(1);
    expect(db._tables.daemon_commands).toEqual([]);
  });

  test("rejects a no-op", async () => {
    const db = seedConv();
    await expect(switchTo(db, {})).rejects.toThrow("Nothing to switch");
    expect(successorOf(db)).toBeUndefined();
  });

  test("retries a failed Codex switch without adding a divider", async () => {
    const db = seedConv();
    Object.assign(db._tables.conversations[0], {
      agent_type: "codex",
      session_error: "Codex history import failed",
    });
    const result = await switchTo(db, { agent_type: "codex" });
    expect(result.switched).toBe(true);
    expect(successorOf(db)).toMatchObject({ requested_agent: "codex" });
    expect(db._tables.messages).toHaveLength(0);
  });

  test("a second change while the first successor is pending fails with a session error", async () => {
    const db = seedConv();
    await switchTo(db, { agent_type: "codex" });
    const second = await switchTo(db, { agent_type: "grok" });
    expect(second.switched).toBe(false);
    expect(successorOf(db)).toMatchObject({ requested_agent: "codex" });
    expect(db._tables.conversations[0].session_error).toBe(
      "A previous run change is still in progress",
    );
  });
});

describe("agent switch failure reporting", () => {
  test.each([undefined, "Codex history import failed"])(
    "does not rewrite an unchanged error: %s",
    async (error) => {
      const db = seedConv();
      db._tables.conversations[0].session_error = error;
      const patch = spyOn(db, "patch");
      await (setSessionError as any)._handler(ctxFor(db), {
        conversation_id: CONV,
        error,
        force: true,
      });
      expect(patch).not.toHaveBeenCalled();
      patch.mockRestore();
    },
  );

  test("clears an error once even when several devices repeat the clear", async () => {
    const db = seedConv();
    db._tables.conversations[0].session_error = "Codex history import failed";
    const patch = spyOn(db, "patch");
    for (let i = 0; i < 4; i++)
      await (setSessionError as any)._handler(ctxFor(db), {
        conversation_id: CONV,
      });
    expect(db._tables.conversations[0].session_error).toBeUndefined();
    expect(patch).toHaveBeenCalledTimes(1);
    patch.mockRestore();
  });

  test("forces the import error past a stale managed-session heartbeat", async () => {
    const db = seedConv({
      managed_sessions: [
        {
          _id: "managed_old_agent",
          conversation_id: CONV,
          session_id: "sess-claude-1",
          user_id: USER,
          last_heartbeat: Date.now(),
        },
      ],
    });

    await (setSessionError as any)._handler(ctxFor(db), {
      conversation_id: CONV,
      error: "Codex history import failed",
    });
    expect(db._tables.conversations[0].session_error).toBeUndefined();

    await (setSessionError as any)._handler(ctxFor(db), {
      conversation_id: CONV,
      error: "Codex history import failed",
      force: true,
    });
    expect(db._tables.conversations[0].session_error).toBe(
      "Codex history import failed",
    );
  });
});

describe("same-agent model changes", () => {
  test("carries the Codex model and effort into the successor run", async () => {
    const db = seedConv();
    Object.assign(db._tables.conversations[0], { agent_type: "codex" });
    const result = await switchTo(db, {
      model: "gpt-6-astra",
      effort: "ultra",
    });
    expect(result.switched).toBe(true);
    expect(successorOf(db)).toMatchObject({
      requested_agent: "codex",
      effort: "ultra",
    });
    expect(db._tables.daemon_commands).toEqual([]);
  });
});

// The row's agent_type is a promise the daemon must keep. Switching a session
// WITH history into a client whose transcript codecast cannot rebuild (cursor,
// opencode; grok and pi until their writers landed) used to stamp the
// row, kill the pane, fail in the daemon, and leave the old agent auto-resuming
// under the wrong label — hiding fork and the model rail behind grok's
// capabilities on a Claude session (2026-09-05). Refuse before any write.
describe("switchSessionAgent refuses agents that cannot rebuild history", () => {
  test("a fork with zero messages copied still requires history import support", async () => {
    const db = seedConv();
    Object.assign(db._tables.conversations[0], {
      message_count: 0,
      fork_status: "copying",
    });
    await expect(
      (switchSessionAgent as any)._handler(ctxFor(db), {
        conversation_id: CONV,
        agent_type: "cursor",
      }),
    ).rejects.toThrow(/Cursor cannot take over/);
    expect(db._tables.daemon_commands).toHaveLength(0);
    expect(db._tables.conversations[0].agent_type).toBe("claude_code");
  });

  test("cursor on a session with messages: no patch, no divider, no daemon command", async () => {
    const db = seedConv();
    await expect(
      (switchSessionAgent as any)._handler(ctxFor(db), {
        conversation_id: CONV,
        agent_type: "cursor",
      }),
    ).rejects.toThrow(/Cursor cannot take over/);

    const conv = db._tables.conversations.find((r: any) => r._id === CONV);
    expect(conv.agent_type).toBe("claude_code");
    expect(conv.model).toBe("claude-sonnet-4-6");
    expect(db._tables.messages.length).toBe(0);
    expect(db._tables.daemon_commands.length).toBe(0);
  });

  test("muse on a session with messages: no patch, no divider, no daemon command", async () => {
    // No transcript writer exists that muse will load, so a switch into muse
    // with history refuses up front (same shape as cursor) instead of
    // stamping an agent the daemon then cannot launch.
    const db = seedConv();
    await expect(
      (switchSessionAgent as any)._handler(ctxFor(db), {
        conversation_id: CONV,
        agent_type: "muse",
      }),
    ).rejects.toThrow(/Muse Spark cannot take over/);

    const conv = db._tables.conversations.find((r: any) => r._id === CONV);
    expect(conv.agent_type).toBe("claude_code");
    expect(db._tables.daemon_commands.length).toBe(0);
  });

  test("grok on a session with messages is a rebuild and goes through", async () => {
    const db = seedConv();
    const result = await switchTo(db, { agent_type: "grok" });
    expect(result.switched).toBe(true);
    expect(successorOf(db)).toMatchObject({ requested_agent: "grok" });
  });

  test.each(["pi", "cursor"])(
    "%s passes the history gate on a blank session but the owned runtime cannot run it",
    async (agent) => {
      const db = seedConv();
      db._tables.conversations[0].message_count = 0;
      const result = await switchTo(db, { agent_type: agent });
      expect(result).toMatchObject({ switched: false, blank: true });
      expect(successorOf(db)).toBeUndefined();
      expect(db._tables.conversations[0].session_error).toContain(
        `${agent} cannot run as an owned session`,
      );
      expect(db._tables.daemon_commands).toEqual([]);
    },
  );
});
