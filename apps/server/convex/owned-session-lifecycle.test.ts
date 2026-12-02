import { registerFixtureBoot } from "../test-helpers/execution-boot.testkit";
import { expect, test } from "bun:test";
import { OWNED_RUNTIMES } from "@codecast/agent-clients/executionBinding";
import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import { asUser, requireFixture } from "../test-helpers/database.testkit";
import { recordDocuments } from "../test-helpers/document-reads.testkit";
import {
  boot,
  machine,
  ownedRuntimeCapabilities,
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
  await registerFixtureBoot(f.t, {
    owner_device_id: machine,
    daemon_boot_id: boot,
    api_token: f.bearer,
    owned_agents: ["codex"],
  });
  await f.t.run(async ({ db }) => {
    const binding = (await db.get(f.binding))!;
    await db.patch(f.binding, {
      handle: ownedHandle,
      capabilities: [
        ...requireFixture(binding.capabilities, "binding capabilities"),
        STEER_BATON_CAPABILITY,
      ],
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
  return f.t
    .query(api.executionBindings.listExecutionWork, {
      owner_device_id: machine,
      daemon_boot_id: daemonBootId,
      protocol_version: 1,
      capabilities: [...EXECUTION_PROTOCOL_CAPABILITIES],
      api_token: f.bearer,
    })
    .then(({ work }) => work);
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
  await registerFixtureBoot(f.t, {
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
  expect(head?.resume_generation).toBe(1);
  expect(head?.restart_generation ?? 0).toBe(0);

  await asUser(f.t, f.owner).mutation(api.sessionRestart.restartSession, {
    conversation_id: f.conversation,
  });

  head = await f.t.run(({ db }) => db.get(f.head));
  expect(head?.resume_generation).toBe(2);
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

test("repairSession restarts fenced owned sessions through requestOwnedResume", async () => {
  const f = await setupOwnedSession();
  await asUser(f.t, f.owner).mutation(api.sessionRestart.killSession, {
    conversation_id: f.conversation,
    mark_completed: true,
  });

  await asUser(f.t, f.owner).mutation(api.sessionRestart.repairSession, {
    conversation_id: f.conversation,
  });

  const head = await f.t.run(({ db }) => db.get(f.head));
  expect(head?.resume_generation).toBe(1);
  expect(head?.restart_generation).toBe(1);
  expect(await listWork(f)).toHaveLength(1);
});

test("fenced sessions without STEER_BATON_CAPABILITY keep legacy Escape routing and refuse a restart", async () => {
  const f = await setupRunLease();
  await asUser(f.t, f.owner).mutation(api.sessionRestart.sendEscapeToSession, {
    conversation_id: f.conversation,
    pressed_at: Date.now(),
  });
  await expect(
    asUser(f.t, f.owner).mutation(api.sessionRestart.restartSession, {
      conversation_id: f.conversation,
    }),
  ).rejects.toThrow("OWNED_RESTART_UNAVAILABLE");

  const commands = await f.t.run(({ db }) =>
    db.query("daemon_commands").collect(),
  );
  const escape = commands.find((cmd) => cmd.command === "escape");
  expect(escape).toBeDefined();
  const parsedEscape = JSON.parse(
    requireFixture(escape?.args, "escape command arguments"),
  );
  expect(parsedEscape.run).toBeUndefined();
  expect(parsedEscape.fencing_token).toBeUndefined();
  expect(parsedEscape.turn).toBeUndefined();
  expect(commands.map((cmd) => cmd.command)).toEqual(["escape"]);
});

test("claimExecutionStart and publishReadyBinding refuse stopped conversations", async () => {
  const f = await setupOwnedSession();
  await asUser(f.t, f.owner).mutation(api.sessionRestart.killSession, {
    conversation_id: f.conversation,
    mark_completed: true,
  });

  const nextBoot = "boot-after-stop";
  await registerFixtureBoot(f.t, {
    owner_device_id: machine,
    daemon_boot_id: nextBoot,
    api_token: f.bearer,
    owned_agents: ["codex"],
  });

  const claimed = await f.t.mutation(
    api.executionBindings.claimExecutionStart,
    {
      conversation_id: f.conversation,
      epoch: 1,
      owner_device_id: machine,
      daemon_boot_id: nextBoot,
      configuration_revision: 1,
      protocol_version: 1,
      required_capabilities: [
        ...EXECUTION_PROTOCOL_CAPABILITIES,
        STEER_BATON_CAPABILITY,
      ],
      proposed_operation_id: "op-after-stop",
      api_token: f.bearer,
    },
  );
  expect(claimed).toMatchObject({
    state: "rejected",
    failure: { code: "EXECUTION_CONVERSATION_STOPPED" },
  });

  const bindingAfterClaim = await f.t.run(({ db }) => db.get(f.binding));
  expect(bindingAfterClaim?.daemon_boot_id).toBe(boot);

  const published = await f.t.mutation(
    api.executionBindings.publishReadyBinding,
    {
      conversation_id: f.conversation,
      epoch: 1,
      requested_agent: "codex",
      actual_agent: "codex",
      transport: "app-server",
      handle: ownedHandle,
      owner_device_id: machine,
      daemon_boot_id: boot,
      runtime_id: "thr_owned_lifecycle",
      operation_id: "operation",
      applied_configuration_revision: 1,
      protocol_version: 1,
      capabilities: [
        ...EXECUTION_PROTOCOL_CAPABILITIES,
        STEER_BATON_CAPABILITY,
      ],
      api_token: f.bearer,
    },
  );
  expect(published).toEqual({
    accepted: false,
    reason: "conversation-stopped",
  });
});

test("late retryable failed settle on a pre-kill message cancels it instead of requeuing", async () => {
  const f = await setupOwnedSession();
  const grant = await f.claim("claim-before-prekill-settle");
  if (grant.status !== "granted") throw new Error("Expected a grant");

  const leaseFence = {
    v: 1 as const,
    bearer: f.bearer,
    session: f.conversation,
    run: grant.run,
    fencing_token: grant.fencing_token,
  };
  const permit = await f.t.mutation(internal.edgeDelivery.next, leaseFence);
  if (permit.status !== "permit") throw new Error("Expected a permit");

  await f.t.mutation(internal.edgeDelivery.start, {
    ...leaseFence,
    attempt_id: permit.attempt_id,
    delivery_id: permit.delivery_id,
    seq: permit.seq,
    intent: permit.intent,
    sender: permit.sender,
  });

  await asUser(f.t, f.owner).mutation(api.sessionRestart.killSession, {
    conversation_id: f.conversation,
    mark_completed: true,
  });

  const settled = await f.t.mutation(internal.edgeDelivery.settle, {
    ...leaseFence,
    attempt_id: permit.attempt_id,
    delivery_id: permit.delivery_id,
    seq: permit.seq,
    intent: permit.intent,
    sender: permit.sender,
    outcome: "failed",
    retryable: true,
    detail: "closed during kill",
  });
  expect(settled).toEqual({ v: 1, status: "recorded" });

  const state = await f.t.run(async ({ db }) => ({
    conv: await db.get(f.conversation),
    messages: await db
      .query("pending_messages")
      .withIndex("by_conversation_id", (q) =>
        q.eq("conversation_id", f.conversation),
      )
      .collect(),
  }));
  expect(state.conv?.has_pending_messages).toBe(false);
  expect(state.messages[0]?.status).toBe("cancelled");
  expect(state.messages[0]?.delivery_status).toBe("rejected");

  const replayed = await f.t.mutation(internal.edgeDelivery.settle, {
    ...leaseFence,
    attempt_id: permit.attempt_id,
    delivery_id: permit.delivery_id,
    seq: permit.seq,
    intent: permit.intent,
    sender: permit.sender,
    outcome: "failed",
    retryable: true,
    detail: "closed during kill",
  });
  expect(replayed).toEqual({ v: 1, status: "duplicate" });
});

test("replaying a pre-kill proven-no-effect settle returns duplicate instead of stale", async () => {
  const f = await setupOwnedSession();
  const grant = await f.claim("claim-before-prekill-evidence-settle");
  if (grant.status !== "granted") throw new Error("Expected a grant");

  const leaseFence = {
    v: 1 as const,
    bearer: f.bearer,
    session: f.conversation,
    run: grant.run,
    fencing_token: grant.fencing_token,
  };
  const permit = await f.t.mutation(internal.edgeDelivery.next, leaseFence);
  if (permit.status !== "permit") throw new Error("Expected a permit");

  await f.t.mutation(internal.edgeDelivery.start, {
    ...leaseFence,
    attempt_id: permit.attempt_id,
    delivery_id: permit.delivery_id,
    seq: permit.seq,
    intent: permit.intent,
    sender: permit.sender,
  });

  await asUser(f.t, f.owner).mutation(api.sessionRestart.killSession, {
    conversation_id: f.conversation,
    mark_completed: true,
  });

  const settleArgs = {
    ...leaseFence,
    attempt_id: permit.attempt_id,
    delivery_id: permit.delivery_id,
    seq: permit.seq,
    intent: permit.intent,
    sender: permit.sender,
    outcome: "failed" as const,
    retryable: true,
    resolution_evidence: "proven-no-effect-after-kill",
  };
  expect(await f.t.mutation(internal.edgeDelivery.settle, settleArgs)).toEqual({
    v: 1,
    status: "recorded",
  });
  expect(await f.t.mutation(internal.edgeDelivery.settle, settleArgs)).toEqual({
    v: 1,
    status: "duplicate",
  });
});

test("kill during startup cleanly stops epoch 1 and opens epoch 2 for later resume", async () => {
  const f = await setupOwnedSession();
  await f.t.run(async ({ db }) => {
    await db.patch(f.binding, {
      state: "requested",
      actual_agent: undefined,
      runtime_id: undefined,
      handle: undefined,
      operation_id: undefined,
      applied_configuration_revision: undefined,
    });
  });

  const caps = ownedRuntimeCapabilities();
  const claimed = await f.t.mutation(
    api.executionBindings.claimExecutionStart,
    {
      conversation_id: f.conversation,
      epoch: 1,
      owner_device_id: machine,
      daemon_boot_id: boot,
      configuration_revision: 1,
      protocol_version: 1,
      required_capabilities: caps,
      proposed_operation_id: "op-start-1",
      api_token: f.bearer,
    },
  );
  expect(claimed).toMatchObject({ state: "claimed" });

  await asUser(f.t, f.owner).mutation(api.sessionRestart.killSession, {
    conversation_id: f.conversation,
    mark_completed: true,
  });

  const published = await f.t.mutation(
    api.executionBindings.publishReadyBinding,
    {
      conversation_id: f.conversation,
      epoch: 1,
      requested_agent: "codex",
      actual_agent: "codex",
      transport: "app-server",
      handle: ownedHandle,
      owner_device_id: machine,
      daemon_boot_id: boot,
      runtime_id: "thr_killed_during_start",
      operation_id: "op-start-1",
      applied_configuration_revision: 1,
      protocol_version: 1,
      capabilities: caps,
      api_token: f.bearer,
    },
  );
  expect(published).toEqual({
    accepted: false,
    reason: "conversation-stopped",
  });
  expect(await listWork(f)).toEqual([]);

  const epoch1 = await f.t.run(({ db }) => db.get(f.binding));
  expect(epoch1?.state).toBe("stopped");
  const head = await f.t.run(({ db }) => db.get(f.head));
  expect(head?.current_epoch).toBe(2);

  await asUser(f.t, f.owner).mutation(api.sessionRestart.restartSession, {
    conversation_id: f.conversation,
  });
  const work = await listWork(f);
  expect(work).toHaveLength(1);
  expect(work[0]?.currentEpoch).toBe(2);
  expect(work[0]?.bindings[0]?.state).toBe("requested");

  const claimed2 = await f.t.mutation(
    api.executionBindings.claimExecutionStart,
    {
      conversation_id: f.conversation,
      epoch: 2,
      owner_device_id: machine,
      daemon_boot_id: boot,
      configuration_revision: 1,
      protocol_version: 1,
      required_capabilities: caps,
      proposed_operation_id: "op-start-2",
      api_token: f.bearer,
    },
  );
  expect(claimed2).toMatchObject({ state: "claimed" });

  const published2 = await f.t.mutation(
    api.executionBindings.publishReadyBinding,
    {
      conversation_id: f.conversation,
      epoch: 2,
      requested_agent: "codex",
      actual_agent: "codex",
      transport: "app-server",
      handle: ownedHandle,
      owner_device_id: machine,
      daemon_boot_id: boot,
      runtime_id: "thr_recovered_epoch_2",
      operation_id: "op-start-2",
      applied_configuration_revision: 1,
      protocol_version: 1,
      capabilities: caps,
      api_token: f.bearer,
    },
  );
  expect(published2).toMatchObject({ accepted: true });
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
  expect(
    JSON.parse(requireFixture(escapes[0]?.args, "escape command arguments")),
  ).toMatchObject({
    conversation_id: f.conversation,
    run: 1,
    fencing_token: grant.fencing_token,
    turn: null,
  });
  expect(
    JSON.parse(
      requireFixture(escapes[1]?.args, "second escape command arguments"),
    ),
  ).toMatchObject({
    conversation_id: f.conversation,
    run: 1,
    fencing_token: grant.fencing_token,
    turn: "turn-active-7",
  });
});
