import { requestOwnedResume } from "./lib/fenced-session-resume.state";
import { enqueuePendingMessage } from "./pendingMessages";
import { publishStartOutcomeInDb } from "./lib/execution-daemon.state";
import {
  fixtureAgentStatuses,
  registerFixtureBoot,
} from "../test-helpers/execution-boot.testkit";
import { requestOwnedRunStop } from "./lib/execution-binding.state";
import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import { EXECUTION_PROTOCOL_CAPABILITIES } from "./lib/execution-binding.validators";
import { expect, test } from "bun:test";
import type { OwnedAgent } from "@codecast/agent-clients/executionBinding";
import {
  asUser,
  requireFixture,
  requireFixtureId,
} from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import {
  boot,
  machine,
  setupRunLease,
} from "../test-helpers/run-lease.testkit";
import { api, internal } from "./_generated/api";

async function device() {
  const f = await setupRunLease();
  await f.t.run(async ({ db }) => {
    await fixtureRows(db, "owned launch faults").device(f.owner, {
      device_id: machine,
      last_seen: Date.now(),
      local_project_roots: ["/fixture"],
    });
  });
  const register = (daemon_boot_id: string, owned_agents: OwnedAgent[]) =>
    registerFixtureBoot(f.t, {
      owner_device_id: machine,
      daemon_boot_id,
      api_token: f.bearer,
      owned_agents,
    });
  const bootRow = () =>
    f.t.run(async ({ db }) =>
      requireFixture(
        await db
          .query("execution_daemon_boots")
          .withIndex("by_user_device", (q) =>
            q.eq("user_id", f.owner).eq("owner_device_id", machine),
          )
          .unique(),
        "the device's current boot",
      ),
    );
  const post = (operation: string, body: object) =>
    f.t.fetch(`/edge/v1/${operation}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${f.bearer}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  return { ...f, register, bootRow, post };
}

test("a newer boot's registration replaces the older boot", async () => {
  const f = await device();
  await f.register(boot, ["claude"]);
  await f.register(`${boot}-next`, ["claude", "codex"]);
  expect(await f.bootRow()).toMatchObject({
    daemon_boot_id: `${boot}-next`,
    agent_statuses: [
      { agent: "codex", status: "owned" },
      { agent: "claude", status: "owned" },
      { agent: "grok", status: "failed" },
      { agent: "antigravity", status: "failed" },
    ],
  });
});

test("boot start allocates boot numbers and a late registration from an older boot is refused", async () => {
  const f = await device();
  const start = (daemon_boot_id: string) =>
    f.t.mutation(api.executionBindings.startExecutionDaemonBoot, {
      owner_device_id: machine,
      daemon_boot_id,
      api_token: f.bearer,
    });
  const register = (
    daemon_boot_id: string,
    boot_number: number,
    registration_seq: number,
    owned_agents: OwnedAgent[],
  ) =>
    f.t.mutation(api.executionBindings.registerExecutionDaemonBoot, {
      owner_device_id: machine,
      daemon_boot_id,
      boot_number,
      registration_seq,
      api_token: f.bearer,
      agent_statuses: fixtureAgentStatuses({ owned_agents }),
    });
  const older = await start(boot);
  expect(await start(boot)).toEqual(older);
  const newer = await start(`${boot}-next`);
  expect(newer.boot_number).toBeGreaterThan(older.boot_number);
  expect(
    await register(`${boot}-next`, newer.boot_number, 2, ["claude", "codex"]),
  ).toEqual({ status: "accepted" });
  expect(
    await register(`${boot}-next`, newer.boot_number, 1, ["claude"]),
  ).toEqual({ status: "superseded" });
  await expect(
    register(boot, older.boot_number, 2, ["claude"]),
  ).rejects.toThrow(/stale_boot/u);
  expect(await f.bootRow()).toMatchObject({
    daemon_boot_id: `${boot}-next`,
  });
});

test("a failed probe fails new launches visibly instead of starting tmux", async () => {
  const f = await device();
  await f.register(boot, []);
  const result = await asUser(f.t, f.owner).mutation(api.dispatch.dispatch, {
    action: "createSession",
    args: [
      {
        agent_type: "claude_code",
        project_path: "/fixture",
        session_id: "claude-probe-failed-session",
        target_device_id: machine,
      },
    ],
  });
  const state = await f.t.run(async ({ db }) => ({
    conversation: await db.get(requireFixtureId(db, "conversations", result)),
    commands: await db.query("daemon_commands").collect(),
  }));
  expect(state.commands).toHaveLength(0);
  expect(state.conversation?.session_error).toContain("Owned launch failed");
});

test("a device acknowledges reconciliation only for its current boot", async () => {
  const f = await device();
  await f.register(boot, ["claude"]);
  await f.t.mutation(api.executionBindings.startExecutionDaemonBoot, {
    owner_device_id: machine,
    daemon_boot_id: "next-boot",
    api_token: f.bearer,
  });
  const post = (daemonBoot: string) =>
    f.post("boot.reconciled", { v: 1, machine, boot: daemonBoot });
  expect((await f.bootRow()).reconciled_at).toBeUndefined();
  expect(await (await post(boot)).json()).toMatchObject({ status: "stale" });
  expect(await (await post("next-boot")).json()).toMatchObject({
    status: "recorded",
  });
  expect(await f.bootRow()).toMatchObject({
    reconciled_at: expect.any(Number),
  });
});

test("Codex launch pins reach the owned work feed and unpinned launches stay unpinned", async () => {
  const f = await device();
  await f.t.run(({ db }) =>
    db.patch(f.conversation, {
      status: "completed",
      live_device_id: undefined,
    }),
  );
  await f.register(boot, ["codex"]);
  const launch = (codexAccount?: string) =>
    asUser(f.t, f.owner).mutation(api.dispatch.dispatch, {
      action: "createSession",
      args: [
        {
          agent_type: "codex",
          project_path: "/fixture",
          target_device_id: machine,
          ...(codexAccount ? { codex_account: codexAccount } : {}),
        },
      ],
    });
  const pinned = await launch("pinned-codex");
  const unpinned = await launch();
  const { work } = await f.t.query(api.executionBindings.listExecutionWork, {
    owner_device_id: machine,
    daemon_boot_id: boot,
    protocol_version: 1,
    capabilities: [...EXECUTION_PROTOCOL_CAPABILITIES],
    api_token: f.bearer,
  });
  const target = (id: unknown) =>
    work.find(({ conversationId }) => conversationId === id)?.bindings[0]
      ?.request.target;
  expect(target(pinned)).toMatchObject({
    requestedAgent: "codex",
    isolation: { codexAccount: "pinned-codex" },
  });
  expect(target(unpinned)).toMatchObject({ requestedAgent: "codex" });
  expect(target(unpinned)?.isolation?.codexAccount).toBeUndefined();
});

test("kill queues one named retirement and the current device confirms it independently of the binding", async () => {
  const f = await device();
  await f.register(boot, ["codex"]);
  await f.t.run(async (ctx) => {
    await ctx.db.patch(f.binding, {
      isolation: { isolated: true, worktree_name: "retire-me" },
      required_capabilities: [
        ...EXECUTION_PROTOCOL_CAPABILITIES,
        STEER_BATON_CAPABILITY,
      ],
    });
    await requestOwnedRunStop(ctx, f.conversation, false);
  });
  const feed = () =>
    f.t.query(api.executionBindings.listExecutionWork, {
      owner_device_id: machine,
      daemon_boot_id: boot,
      protocol_version: 1,
      capabilities: [...EXECUTION_PROTOCOL_CAPABILITIES],
      api_token: f.bearer,
    });
  expect((await feed()).pendingWorktreeRetirements).toEqual([]);
  await f.t.run(async (ctx) => {
    await requestOwnedRunStop(ctx, f.conversation, true);
    await requestOwnedRunStop(ctx, f.conversation, true);
  });
  const {
    pendingWorktreeRetirements: [retirement, ...duplicates],
  } = await feed();
  expect(duplicates).toEqual([]);
  expect(retirement).toMatchObject({
    conversationId: f.conversation,
    worktreeName: "retire-me",
    epoch: 1,
  });
  const confirm = await f.post("worktree-retirement.confirm", {
    v: 1,
    machine,
    boot,
    retirement_id: retirement!.id,
  });
  expect(await confirm.json()).toMatchObject({ status: "recorded" });
  expect((await feed()).pendingWorktreeRetirements).toEqual([]);
});

test("both claim routes report busy until a registered boot is reconciled", async () => {
  const f = await device();
  const identity = {
    owner_device_id: machine,
    daemon_boot_id: boot,
    api_token: f.bearer,
  };
  await f.t.mutation(api.executionBindings.startExecutionDaemonBoot, identity);
  const claimStart = () =>
    f.t.mutation(api.executionBindings.claimExecutionStart, {
      ...identity,
      conversation_id: f.conversation,
      epoch: 1,
      configuration_revision: 1,
      protocol_version: 1,
      required_capabilities: [...EXECUTION_PROTOCOL_CAPABILITIES],
      proposed_operation_id: "try-start",
    });
  const busy = { reason: "boot_reconciling", retry_after_ms: 1000 };
  expect(await claimStart()).toMatchObject({ state: "busy", ...busy });
  expect(await f.claim("try-run")).toMatchObject({ status: "busy", ...busy });
  await f.register(boot, ["codex"]);
  expect(await claimStart()).toMatchObject({ state: "ready" });
  expect(await f.claim("try-run")).toMatchObject({ status: "granted" });
});

test("a stopping run renews its current lease without reviving the conversation", async () => {
  const f = await device();
  await f.register(boot, ["codex"]);
  const claim = await f.claim("stop-claim");
  if (claim.status !== "granted") throw new Error("expected lease");
  await f.t.run(async ({ db }) => {
    await db.patch(f.binding, { state: "stopped" });
    await db.patch(f.conversation, { status: "completed" });
  });
  const renew = async (options: {
    stopping?: boolean;
    fencing_token?: string;
  }) =>
    (
      await f.post("renew", {
        v: 1,
        run: 1,
        session: f.conversation,
        fencing_token: claim.fencing_token,
        ...options,
      })
    ).json();
  expect(await renew({})).toMatchObject({ status: "stale" });
  expect(
    await renew({ stopping: true, fencing_token: "old-claim" }),
  ).toMatchObject({ status: "stale" });
  expect(await renew({ stopping: true })).toMatchObject({ status: "renewed" });
  expect(await f.t.run(({ db }) => db.get(f.conversation))).toMatchObject({
    status: "completed",
  });
});

test.each(["revive", "message"] as const)(
  "%s removes every pending retirement for the conversation",
  async (mode) => {
    const f = await device();
    await f.register(boot, ["codex"]);
    await f.t.run(async (ctx) => {
      await ctx.db.patch(f.binding, {
        isolation: { isolated: true, worktree_name: "keep-this" },
        required_capabilities: [
          ...EXECUTION_PROTOCOL_CAPABILITIES,
          STEER_BATON_CAPABILITY,
        ],
      });
      await ctx.db.patch(f.conversation, { execution_stopped: true });
      await requestOwnedRunStop(ctx, f.conversation, true);
      expect(
        await ctx.db.query("pending_worktree_retirements").collect(),
      ).toHaveLength(1);
      const conversation = (await ctx.db.get(f.conversation))!;
      if (mode === "revive") await requestOwnedResume(ctx, conversation);
      else
        await enqueuePendingMessage(ctx, conversation, f.owner, {
          content: "Continue",
          client_id: "revive-message",
        });
      expect(
        await ctx.db.query("pending_worktree_retirements").collect(),
      ).toEqual([]);
      expect(await ctx.db.get(f.conversation)).not.toHaveProperty(
        "execution_stopped",
      );
    });
  },
);

test.each(["start-failed-before-effect", "start-ambiguous"] as const)(
  "%s leaves the conversation open for recovery",
  async (outcome) => {
    const f = await device();
    await f.t.run(async (ctx) => {
      await ctx.db.patch(f.binding, { state: "starting" });
      const conversation = (await ctx.db.get(f.conversation))!;
      expect(
        await publishStartOutcomeInDb(ctx, f.owner, {
          conversationId: f.conversation,
          epoch: 1,
          ownerDeviceId: machine,
          daemonBootId: boot,
          configurationRevision: 1,
          operationId: "operation",
          failureCode: "START_FAILED",
          failureMessage: "Check this launch",
          outcome,
          now: Date.now(),
        }),
      ).toEqual({ accepted: true });
      expect(await ctx.db.get(f.conversation)).toMatchObject({
        status: conversation.status,
        session_error: "Check this launch",
      });
    });
  },
);

test("reconfigure switches the fenced successor agent without inheriting its model or an unsupported effort", async () => {
  const f = await device();
  await f.register(boot, ["claude", "codex"]);
  await f.t.run(async ({ db }) => {
    await db.patch(f.conversation, { agent_type: "claude_code" });
    await db.patch(f.binding, {
      requested_agent: "claude",
      model: "opus",
      effort: "unsupported-fixture-effort",
    });
  });
  expect(
    await asUser(f.t, f.owner).mutation(api.sessionControl.reconfigureSession, {
      conversation_id: f.conversation,
      agent_type: "codex",
      project_path: "/fixture/next",
    }),
  ).toMatchObject({ reconfigured: true });
  const head = await f.t.run(({ db }) => db.get(f.head));
  expect(head).toMatchObject({
    current_epoch: 1,
    successor_intent: {
      requested_agent: "codex",
      transport: "app-server",
      project_path: "/fixture/next",
      status: "pending",
    },
  });
  expect(head?.successor_intent).not.toHaveProperty("model");
  expect(head?.successor_intent).not.toHaveProperty("effort");
});

test("a fenced context overflow queues recovery for an owned successor", async () => {
  const f = await device();
  await f.register(boot, ["codex"]);
  const parkedAt = Date.now();
  await f.t.run(({ db }) =>
    db.patch(f.conversation, {
      status: "active",
      project_path: "/fixture",
      pending_api_error: true,
      pending_api_error_kind: "context",
      pending_api_error_at: parkedAt,
    }),
  );
  const input = await f.t.query(internal.handoff.recoveryInput, {
    conversation_id: f.conversation,
  });
  expect(input).toMatchObject({ parked_at: parkedAt });
  const prompt = "Continue the work from this context brief.";
  expect(
    await f.t.mutation(internal.handoff.applyContextRecovery, {
      conversation_id: f.conversation,
      parked_at: parkedAt,
      mode: input!.mode,
      prompt,
    }),
  ).toEqual({ recovered: true, mode: input!.mode });
  const intent = await f.t.run(async ({ db }) => {
    expect(await db.get(f.conversation)).toMatchObject({
      pending_api_error: false,
    });
    const head = await db.get(f.head);
    expect(head).toMatchObject({
      current_epoch: 1,
      successor_intent: {
        requested_agent: "codex",
        status: "pending",
        recovery_prompt: prompt,
      },
    });
    expect(await db.query("daemon_commands").collect()).toEqual([]);
    return head!.successor_intent!;
  });
  const consume = () =>
    f.t.mutation(api.executionBindings.requestExecutionSuccessor, {
      conversation_id: f.conversation,
      intent_id: intent.intent_id,
      expected_current_epoch: intent.expected_current_epoch,
      policy: intent.policy,
      api_token: f.bearer,
      target: {
        requested_agent: intent.requested_agent,
        transport: intent.transport,
        project_path: intent.project_path,
        isolation: intent.isolation,
        configuration_revision: intent.configuration_revision,
        model: intent.model,
        effort: intent.effort,
        owner_device_id: machine,
        daemon_boot_id: boot,
        protocol_version: intent.protocol_version,
        required_capabilities: intent.required_capabilities,
      },
    });
  expect(await consume()).toMatchObject({ epoch: 2, created: true });
  expect(await consume()).toMatchObject({ epoch: 2, created: false });
  await f.t.run(async ({ db }) => {
    const messages = await db.query("pending_messages").collect();
    expect(messages.filter(({ content }) => content === prompt)).toEqual([
      expect.objectContaining({ execution_epoch: 2 }),
    ]);
  });
});

test("a launch on a probing boot reports the agent check without enqueuing a command", async () => {
  const f = await device();
  await f.t.mutation(api.executionBindings.startExecutionDaemonBoot, {
    owner_device_id: machine,
    daemon_boot_id: boot,
    api_token: f.bearer,
  });
  const result = await asUser(f.t, f.owner).mutation(api.dispatch.dispatch, {
    action: "createSession",
    args: [
      {
        agent_type: "claude_code",
        project_path: "/fixture",
        target_device_id: machine,
      },
    ],
  });
  const state = await f.t.run(async ({ db }) => ({
    session: await db.get(requireFixtureId(db, "conversations", result)),
    commands: await db.query("daemon_commands").collect(),
  }));
  expect(state.session).toMatchObject({
    status: "completed",
    session_error: expect.stringContaining("Checking the claude version"),
  });
  expect(state.commands).toEqual([]);
});

test("stopping a card drops work and an explicit revival returns the same epoch", async () => {
  const f = await device();
  await f.register(boot, ["codex"]);
  const work = () =>
    f.t.query(api.executionBindings.listExecutionWork, {
      owner_device_id: machine,
      daemon_boot_id: boot,
      protocol_version: 1,
      capabilities: [...EXECUTION_PROTOCOL_CAPABILITIES],
      api_token: f.bearer,
    });
  await f.t.run(({ db }) =>
    db.patch(f.binding, {
      required_capabilities: [
        ...EXECUTION_PROTOCOL_CAPABILITIES,
        STEER_BATON_CAPABILITY,
      ],
    }),
  );
  expect(
    (await work()).work.map(({ conversationId }) => conversationId),
  ).toContain(f.conversation);
  await asUser(f.t, f.owner).mutation(api.sessionRestart.killSession, {
    conversation_id: f.conversation,
    mark_completed: true,
  });
  expect(
    (await work()).work.map(({ conversationId }) => conversationId),
  ).not.toContain(f.conversation);
  expect(
    await f.t.run(({ db }) => db.query("daemon_commands").collect()),
  ).toEqual([]);
  expect(await f.t.run(({ db }) => db.get(f.conversation))).toMatchObject({
    execution_stopped: true,
  });
  await asUser(f.t, f.owner).mutation(api.sessionRestart.restartSession, {
    conversation_id: f.conversation,
  });
  expect((await work()).work).toContainEqual(
    expect.objectContaining({
      conversationId: f.conversation,
      currentEpoch: 1,
    }),
  );
});
