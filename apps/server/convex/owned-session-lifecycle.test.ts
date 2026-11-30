import { expect, test } from "bun:test";
import { OWNED_RUNTIMES } from "@codecast/agent-clients/executionBinding";
import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import { asUser } from "../test-helpers/database.testkit";
import { recordDocuments } from "../test-helpers/document-reads.testkit";
import {
  boot,
  machine,
  setupRunLease,
} from "../test-helpers/run-lease.testkit";
import { api, internal } from "./_generated/api";
import { resumeConversationSession } from "./daemonCommandUtils";
import { EXECUTION_PROTOCOL_CAPABILITIES } from "./executionBindings";
import { sessionStartOf, syncSessionStart } from "./lib/sessionStarts";

const ownedHandle =
  OWNED_RUNTIMES.codex.checkpointPrefix +
  JSON.stringify({
    threadId: "thr_owned_lifecycle",
    sandbox: "read-only",
    approvalPolicy: "on-request",
  });

async function setupOwnedSession() {
  const f = await setupRunLease();
  await f.t.mutation(api.executionBindings.registerExecutionDaemonBoot, {
    owner_device_id: machine,
    daemon_boot_id: boot,
    api_token: f.bearer,
    owned_agents: ["codex"],
  });
  await f.t.run(async ({ db }) => {
    const binding = (await db.get(f.binding))!;
    await db.patch(f.binding, {
      handle: ownedHandle,
      capabilities: [...binding.capabilities, STEER_BATON_CAPABILITY],
      required_capabilities: [
        ...binding.required_capabilities,
        STEER_BATON_CAPABILITY,
      ],
    });
    await syncSessionStart(db, f.conversation);
  });
  return f;
}

function listWork(
  f: Awaited<ReturnType<typeof setupRunLease>>,
  daemonBootId = boot,
) {
  return f.t.query(api.executionBindings.listExecutionWork, {
    owner_device_id: machine,
    daemon_boot_id: daemonBootId,
    protocol_version: 1,
    capabilities: [...EXECUTION_PROTOCOL_CAPABILITIES],
    api_token: f.bearer,
    owned_agents: ["codex"],
  });
}

test("killing an owned session removes it from executionWorkFor and refuses run lease claims", async () => {
  const f = await setupOwnedSession();
  expect(await listWork(f)).toHaveLength(1);

  await asUser(f.t, f.owner).mutation(api.sessionRestart.killSession, {
    conversation_id: f.conversation,
    mark_completed: true,
  });

  const card = await f.t.run(({ db }) => sessionStartOf(db, f.conversation));
  expect(card?.execution_stopped).toBe(true);

  const afterKill = await recordDocuments(() => listWork(f));
  expect(afterKill.result).toEqual([]);
  expect(afterKill.reads.has(f.conversation)).toBe(false);

  const leaseAttempt = await f.claim("claim-after-kill");
  expect(leaseAttempt.status).toBe("stale");

  const nextBoot = "daemon-boot-after-restart";
  await f.t.mutation(api.executionBindings.registerExecutionDaemonBoot, {
    owner_device_id: machine,
    daemon_boot_id: nextBoot,
    api_token: f.bearer,
    owned_agents: ["codex"],
  });
  expect(await listWork(f, nextBoot)).toEqual([]);
});

test("closing an owned session marks execution_stopped, omits it from work, and refuses lease claims", async () => {
  const f = await setupOwnedSession();
  await f.t.run(async ({ db }) => {
    for (const row of await db
      .query("pending_messages")
      .withIndex("by_conversation_id", (q) =>
        q.eq("conversation_id", f.conversation),
      )
      .collect()) {
      await db.delete(row._id);
    }
    await db.patch(f.conversation, {
      session_id: "sess-close",
      message_count: 1,
      has_pending_messages: false,
    });
    await db.insert("messages", {
      conversation_id: f.conversation,
      role: "user",
      content: "hello",
      message_uuid: "msg-close-1",
      timestamp: Date.now(),
    });
  });
  expect(await listWork(f)).toHaveLength(1);

  const closedAt = Date.now();
  await asUser(f.t, f.owner).mutation(api.dispatch.dispatch, {
    action: "closeSession",
    args: [f.conversation],
    patches: {
      conversations: {
        [f.conversation]: { inbox_dismissed_at: closedAt },
      },
    },
  });

  const card = await f.t.run(({ db }) => sessionStartOf(db, f.conversation));
  expect(card?.execution_stopped).toBe(true);
  expect(await listWork(f)).toEqual([]);
  expect((await f.claim("claim-after-close")).status).toBe("stale");
});

test("restoring a card killed without mark_completed keeps the owned session stopped", async () => {
  const f = await setupOwnedSession();
  await asUser(f.t, f.owner).mutation(api.sessionRestart.killSession, {
    conversation_id: f.conversation,
    mark_completed: false,
  });
  expect(await listWork(f)).toEqual([]);

  await asUser(f.t, f.owner).mutation(
    api.cliSessionActions.cliSetSessionVisibility,
    {
      session: String(f.conversation),
      action: "undismiss",
    },
  );

  const conv = await f.t.run(({ db }) => db.get(f.conversation));
  expect(conv?.inbox_killed_at).toBeUndefined();
  expect(conv?.status).toBe("completed");
  expect(await listWork(f)).toEqual([]);
});

test("restarting a killed owned session routes through requestOwnedResume without legacy commands", async () => {
  const f = await setupOwnedSession();
  await asUser(f.t, f.owner).mutation(api.sessionRestart.killSession, {
    conversation_id: f.conversation,
    mark_completed: true,
  });
  expect(await listWork(f)).toEqual([]);

  const beforeCommands = await f.t.run(({ db }) =>
    db.query("daemon_commands").collect(),
  );

  await asUser(f.t, f.owner).mutation(api.sessionRestart.restartSession, {
    conversation_id: f.conversation,
  });

  const afterCommands = await f.t.run(({ db }) =>
    db.query("daemon_commands").collect(),
  );
  const added = afterCommands.slice(beforeCommands.length);
  expect(added).toEqual([]);

  const conv = await f.t.run(({ db }) => db.get(f.conversation));
  expect(conv?.inbox_killed_at).toBeUndefined();
  expect(conv?.status).toBe("active");

  const head = await f.t.run(({ db }) => db.get(f.head));
  expect(head?.resume_generation).toBe(1);
  expect(head?.restart_generation).toBe(1);

  const work = await listWork(f);
  expect(work).toHaveLength(1);
  expect(work[0]?.resumeGeneration).toBe(1);
  expect(work[0]?.restartGeneration).toBe(1);
});

test("releaseRunLease succeeds after kill so a human send within 30s can claim immediately", async () => {
  const f = await setupOwnedSession();
  const grant = await f.claim("claim-before-kill");
  if (grant.status !== "granted") throw new Error("Expected a grant");

  await asUser(f.t, f.owner).mutation(api.sessionRestart.killSession, {
    conversation_id: f.conversation,
    mark_completed: true,
  });

  const released = await f.t.mutation(
    internal.edgeRunLease.release,
    f.requestFence(grant.fencing_token),
  );
  expect(released).toMatchObject({ status: "released" });

  await asUser(f.t, f.owner).mutation(
    api.pendingMessages.sendMessageToSession,
    {
      conversation_id: f.conversation,
      content: "wake back up immediately",
      client_id: "human-send-within-30s",
      human: true,
    },
  );

  expect(await listWork(f)).toHaveLength(1);
  const reclaimed = await f.claim("claim-after-revive");
  expect(reclaimed.status).toBe("granted");
});

test("executionWorkFor omits bindings whose session_starts card or conversation is missing", async () => {
  const f = await setupOwnedSession();
  expect(await listWork(f)).toHaveLength(1);

  await f.t.run(async ({ db }) => {
    const card = await sessionStartOf(db, f.conversation);
    if (card) await db.delete(card._id);
  });
  expect(await listWork(f)).toEqual([]);

  await f.t.run(async ({ db }) => {
    await db.delete(f.conversation);
  });
  expect(await listWork(f)).toEqual([]);
});

test("gentle resume does not disturb a live leased owned session while restart bumps restart_generation", async () => {
  const f = await setupOwnedSession();
  const grant = await f.claim("live-lease-for-resume");
  if (grant.status !== "granted") throw new Error("Expected a grant");

  await f.t.run((ctx) =>
    resumeConversationSession(ctx, f.owner, f.conversation),
  );

  let head = await f.t.run(({ db }) => db.get(f.head));
  expect(head?.resume_generation ?? 0).toBe(0);
  expect(head?.restart_generation ?? 0).toBe(0);

  await asUser(f.t, f.owner).mutation(api.sessionRestart.restartSession, {
    conversation_id: f.conversation,
  });

  head = await f.t.run(({ db }) => db.get(f.head));
  expect(head?.resume_generation).toBe(1);
  expect(head?.restart_generation).toBe(1);
});

test("restoring a closed session or a killed persistent anchor keeps it stopped until explicit restart", async () => {
  const f = await setupOwnedSession();
  await f.t.run(async ({ db }) => {
    await db.patch(f.conversation, {
      session_id: "sess-closed-restore",
      message_count: 1,
      has_pending_messages: false,
      inbox_dismissed_at: 1000,
      inbox_closed_at: 1000,
    });
    await syncSessionStart(db, f.conversation);
  });
  expect(await listWork(f)).toEqual([]);

  await asUser(f.t, f.owner).mutation(api.dispatch.dispatch, {
    action: "restoreSession",
    args: [f.conversation],
    patches: {
      conversations: {
        [f.conversation]: { inbox_dismissed_at: null },
      },
    },
  });
  expect(await listWork(f)).toEqual([]);
  const restoredClosed = await f.t.run(({ db }) => db.get(f.conversation));
  expect(restoredClosed?.status).toBe("completed");

  const p = await setupOwnedSession();
  await p.t.run(async ({ db }) => {
    await db.patch(p.conversation, { persistent: true });
    await syncSessionStart(db, p.conversation);
  });
  await asUser(p.t, p.owner).mutation(api.sessionRestart.killSession, {
    conversation_id: p.conversation,
    mark_completed: false,
  });
  expect(await listWork(p)).toEqual([]);

  await asUser(p.t, p.owner).mutation(api.dispatch.dispatch, {
    action: "restoreSession",
    args: [p.conversation],
    patches: {
      conversations: {
        [p.conversation]: {
          inbox_dismissed_at: null,
          inbox_killed_at: null,
        },
      },
    },
  });
  const restoredPersistent = await p.t.run(({ db }) => db.get(p.conversation));
  expect(restoredPersistent?.status).toBe("active");
  expect(restoredPersistent?.execution_stopped).toBe(true);
  expect(await listWork(p)).toEqual([]);

  await asUser(p.t, p.owner).mutation(api.sessionRestart.restartSession, {
    conversation_id: p.conversation,
  });
  const revivedPersistent = await p.t.run(({ db }) => db.get(p.conversation));
  expect(revivedPersistent?.execution_stopped).toBeUndefined();
  expect(await listWork(p)).toHaveLength(1);
});

test("repairSession refuses legacy forceReconstitute on fenced owned sessions", async () => {
  const f = await setupOwnedSession();
  await expect(
    asUser(f.t, f.owner).mutation(api.sessionRestart.repairSession, {
      conversation_id: f.conversation,
    }),
  ).rejects.toThrow("Fenced owned sessions do not support");
});

test("sendEscapeToSession stamps run, fencing_token, and open turn or explicit null turn", async () => {
  const f = await setupOwnedSession();
  const grant = await f.claim("escape-lease-claim");
  if (grant.status !== "granted") throw new Error("Expected a grant");

  await asUser(f.t, f.owner).mutation(api.sessionRestart.sendEscapeToSession, {
    conversation_id: f.conversation,
    pressed_at: Date.now(),
  });

  await f.t.run(async ({ db }) => {
    const existing = await db
      .query("run_turn_projections")
      .withIndex("by_conversation_run", (q) =>
        q.eq("conversation_id", f.conversation).eq("run", 1),
      )
      .unique();
    if (existing) {
      await db.patch(existing._id, {
        turn_ids: ["turn-active-7"],
        open_turn: { id: "turn-active-7", prompt_ids: [] },
        received_at: Date.now(),
      });
    } else {
      await db.insert("run_turn_projections", {
        conversation_id: f.conversation,
        owner_user_id: f.owner,
        binding_id: f.binding,
        run: 1,
        status: "active",
        turn_ids: ["turn-active-7"],
        open_turn: { id: "turn-active-7", prompt_ids: [] },
        received_at: Date.now(),
      });
    }
  });

  await asUser(f.t, f.owner).mutation(api.sessionRestart.sendEscapeToSession, {
    conversation_id: f.conversation,
    pressed_at: Date.now(),
  });

  const commands = await f.t.run(({ db }) =>
    db.query("daemon_commands").collect(),
  );
  const escapes = commands.filter((cmd) => cmd.command === "escape");
  expect(escapes).toHaveLength(2);
  expect(JSON.parse(escapes[0]!.args)).toMatchObject({
    conversation_id: f.conversation,
    run: 1,
    fencing_token: grant.fencing_token,
    turn: null,
  });
  expect(JSON.parse(escapes[1]!.args)).toMatchObject({
    conversation_id: f.conversation,
    run: 1,
    fencing_token: grant.fencing_token,
    turn: "turn-active-7",
  });
});
