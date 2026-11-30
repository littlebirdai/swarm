import { expect, test } from "bun:test";
import {
  OWNED_RUNTIMES,
  type OwnedAgent,
} from "@codecast/agent-clients/executionBinding";
import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import { asUser, countDatabaseReads } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import {
  boot,
  machine,
  setupRunLease,
} from "../test-helpers/run-lease.testkit";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { EXECUTION_PROTOCOL_CAPABILITIES } from "./executionBindings";
import { registerExecutionDaemonBootInDb } from "./lib/execution-daemon.state";
import { unownedRuntimeError } from "./lib/unowned-boot.state";

const ownedCapabilities = [
  ...EXECUTION_PROTOCOL_CAPABILITIES,
  STEER_BATON_CAPABILITY,
];

async function launch(
  agent_type: "claude_code" | "codex",
  owned: OwnedAgent[],
  claudeBackend?: "sdk" | "tmux",
) {
  const f = await setupRunLease();
  await f.t.run(async ({ db }) => {
    await fixtureRows(db, "owned claude enrollment").device(f.owner, {
      device_id: machine,
      last_seen: Date.now(),
      local_project_roots: ["/fixture"],
    });
  });
  const register = (owned_agents: OwnedAgent[]) =>
    f.t.mutation(api.executionBindings.registerExecutionDaemonBoot, {
      owner_device_id: machine,
      daemon_boot_id: boot,
      api_token: f.bearer,
      owned_agents,
    });
  await register(owned);
  if (claudeBackend)
    await asUser(f.t, f.owner).mutation(api.users.setClaudeBackend, {
      backend: claudeBackend,
    });
  const conversation = (await asUser(f.t, f.owner).mutation(
    api.dispatch.dispatch,
    {
      action: "createSession",
      args: [
        {
          agent_type,
          project_path: "/fixture",
          session_id: `${agent_type}-created-session`,
          target_device_id: machine,
        },
      ],
    },
  )) as Id<"conversations">;
  const inspect = () =>
    f.t.run(async ({ db }) => ({
      conversation: await db.get(conversation),
      head: await db
        .query("conversation_execution_heads")
        .withIndex("by_conversation", (q) =>
          q.eq("conversation_id", conversation),
        )
        .unique(),
      bindings: await db
        .query("execution_bindings")
        .filter((q) => q.eq(q.field("conversation_id"), conversation))
        .collect(),
      commands: await db.query("daemon_commands").collect(),
    }));
  const fence = {
    conversation_id: conversation,
    owner_device_id: machine,
    daemon_boot_id: boot,
    epoch: 1,
    protocol_version: 1,
    api_token: f.bearer,
  };
  const claimStart = () =>
    f.t.mutation(api.executionBindings.claimExecutionStart, {
      ...fence,
      configuration_revision: 1,
      required_capabilities: ownedCapabilities,
      proposed_operation_id: "launch-operation",
    });
  const publishReady = (handle: string, transport: "sdk" | "tmux" = "sdk") =>
    f.t.mutation(api.executionBindings.publishReadyBinding, {
      ...fence,
      requested_agent: "claude",
      actual_agent: "claude",
      transport,
      runtime_id: "claude-session",
      handle,
      operation_id: "launch-operation",
      applied_configuration_revision: 1,
      capabilities: ownedCapabilities,
    });
  const listWork = (owned_agents?: OwnedAgent[]) =>
    f.t.query(api.executionBindings.listExecutionWork, {
      owner_device_id: machine,
      daemon_boot_id: boot,
      protocol_version: 1,
      capabilities: [...EXECUTION_PROTOCOL_CAPABILITIES],
      api_token: f.bearer,
      ...(owned_agents ? { owned_agents } : {}),
    });
  return {
    ...f,
    conversation,
    inspect,
    register,
    claimStart,
    publishReady,
    listWork,
  };
}

const claudeHandle = OWNED_RUNTIMES.claude.checkpointPrefix + "claude-session";

test("a fresh Claude session enrolls on the owned SDK runtime when the boot owns Claude", async () => {
  const f = await launch("claude_code", ["codex", "claude"]);
  const state = await f.inspect();
  expect(state.conversation?.execution_protocol_state).toBe("fenced");
  expect(state.head).toMatchObject({ current_epoch: 1 });
  expect(state.commands).toHaveLength(0);
  expect(state.bindings).toMatchObject([
    {
      epoch: 1,
      requested_agent: "claude",
      transport: "sdk",
      daemon_boot_id: boot,
      required_capabilities: expect.arrayContaining([STEER_BATON_CAPABILITY]),
    },
  ]);
});

test.each([
  ["claude_code", ["codex"]],
  ["codex", ["claude"]],
] as const)(
  "a %s launch keeps the legacy start when the boot owns only %j",
  async (agentType, owned) => {
    const f = await launch(agentType, [...owned]);
    const state = await f.inspect();
    expect(state.conversation?.execution_protocol_state).toBeUndefined();
    expect(state.head).toBeNull();
    expect(state.commands).toMatchObject([
      { command: "start_session", target_device_id: machine },
    ]);
  },
);

test.each([
  ["claude_code", "unset", true],
  ["claude_code", "sdk", true],
  ["claude_code", "tmux", false],
  ["codex", "tmux", true],
] as const)(
  "a %s launch with the Claude setting %s enrolls on the owned runtime: %p",
  async (agentType, setting, enrolled) => {
    const f = await launch(
      agentType,
      ["codex", "claude"],
      setting === "unset" ? undefined : setting,
    );
    const state = await f.inspect();
    if (enrolled) {
      expect(state.conversation?.execution_protocol_state).toBe("fenced");
      expect(state.commands).toHaveLength(0);
      expect(state.bindings).toMatchObject([
        { requested_agent: agentType === "codex" ? "codex" : "claude" },
      ]);
    } else {
      expect(state.conversation?.execution_protocol_state).toBeUndefined();
      expect(state.head).toBeNull();
      expect(state.bindings).toHaveLength(0);
      expect(state.commands).toMatchObject([
        { command: "start_session", target_device_id: machine },
      ]);
    }
  },
);

test("an owned Claude binding becomes ready only with its own transport and handle", async () => {
  const f = await launch("claude_code", ["claude"]);
  expect(await f.claimStart()).toMatchObject({ state: "claimed" });
  expect(
    await f.publishReady(
      OWNED_RUNTIMES.codex.checkpointPrefix + '{"threadId":"thread"}',
    ),
  ).toEqual({ accepted: false, reason: "steer-runtime-mismatch" });
  expect(await f.publishReady(claudeHandle, "tmux")).toEqual({
    accepted: false,
    reason: "steer-runtime-mismatch",
  });
  expect(await f.publishReady(claudeHandle)).toMatchObject({
    accepted: true,
  });
});

test("a boot that stops owning Claude cannot claim the owned Claude start", async () => {
  const f = await launch("claude_code", ["claude"]);
  await f.register(["codex"]);
  expect(await f.claimStart()).toMatchObject({
    state: "rejected",
    failure: { code: "EXECUTION_BINDING_FENCE_MISMATCH" },
  });
  await f.register(["claude"]);
  expect(await f.claimStart()).toMatchObject({ state: "claimed" });
});

test("the work feed gives the owned Claude inbox only to a handshake that owns Claude", async () => {
  const f = await launch("claude_code", ["claude"]);
  await f.claimStart();
  await f.publishReady(claudeHandle);
  const item = expect.objectContaining({ conversationId: f.conversation });
  expect(await f.listWork()).not.toContainEqual(item);
  expect(await f.listWork(["codex"])).not.toContainEqual(item);
  expect(await f.listWork(["claude"])).toContainEqual(
    expect.objectContaining({
      conversationId: f.conversation,
      nextDeliverySequence: expect.any(Number),
    }),
  );
  await f.register(["codex", "claude"]);
  expect(await f.listWork(["codex"])).not.toContainEqual(item);
  await f.register(["codex"]);
  expect(await f.listWork(["claude"])).not.toContainEqual(item);
});

test.each([
  ["claude", "tmux", "steer requires an owned runtime"],
  ["codex", "sdk", "steer requires an owned runtime"],
  ["claude", "sdk", null],
] as const)(
  "steer on %s over %s is refused unless the pair is an owned runtime",
  async (agent, transport, refusal) => {
    const f = await setupRunLease();
    await f.t.mutation(api.executionBindings.registerExecutionDaemonBoot, {
      owner_device_id: machine,
      daemon_boot_id: boot,
      api_token: f.bearer,
      owned_agents: ["codex", "claude"],
    });
    const conversation_id = await f.t.run(({ db }) =>
      fixtureRows(db, "owned runtime pair").conversation(f.owner, {
        agent_type: agent === "claude" ? "claude_code" : "codex",
      }),
    );
    const initialize = f.t.mutation(
      api.executionBindings.initializeFencedExecution,
      {
        conversation_id,
        api_token: f.bearer,
        target: {
          owner_device_id: machine,
          daemon_boot_id: boot,
          project_path: "/fixture",
          requested_agent: agent,
          transport,
          configuration_revision: 1,
          protocol_version: 1,
          required_capabilities: ownedCapabilities,
        },
      },
    );
    if (refusal) await expect(initialize).rejects.toThrow(refusal);
    else
      await expect(initialize).resolves.toEqual({ state: "fenced", epoch: 1 });
  },
);

test("a boot that stops owning Claude flags its owned Claude session until it owns Claude again", async () => {
  const f = await launch("claude_code", ["claude"]);
  await f.claimStart();
  await f.publishReady(claudeHandle);
  await f.register(["codex"]);
  expect((await f.inspect()).conversation?.session_error).toBe(
    unownedRuntimeError("claude"),
  );
  expect(unownedRuntimeError("claude")).toContain("Claude Code");
  await f.register(["codex", "claude"]);
  expect((await f.inspect()).conversation?.session_error).toBeUndefined();
});

test("an unrelated session error survives a boot registration", async () => {
  const f = await launch("claude_code", ["claude"]);
  await f.claimStart();
  await f.publishReady(claudeHandle);
  await f.t.run(({ db }) =>
    db.patch(f.conversation, { session_error: "something else" }),
  );
  await f.register(["claude"]);
  await f.register(["codex"]);
  await f.register(["claude"]);
  expect((await f.inspect()).conversation?.session_error).toBe(
    "something else",
  );
});

test.each([
  ["completed", { status: "completed" as const }],
  ["killed", { inbox_killed_at: 1 }],
])(
  "a %s owned Claude session gets no error when its boot stops owning Claude",
  async (_state, retired) => {
    const f = await launch("claude_code", ["claude"]);
    await f.claimStart();
    await f.publishReady(claudeHandle);
    await f.t.run(({ db }) => db.patch(f.conversation, retired));
    await f.register(["codex"]);
    expect((await f.inspect()).conversation?.session_error).toBeUndefined();
  },
);

test.each([
  ["completed", { status: "completed" as const }],
  ["killed", { inbox_killed_at: 1 }],
])(
  "a flagged owned Claude session that is then %s loses the error when the daemon registers its next boot",
  async (_state, retired) => {
    const f = await launch("claude_code", ["claude"]);
    await f.claimStart();
    await f.publishReady(claudeHandle);
    await f.register(["codex"]);
    expect((await f.inspect()).conversation?.session_error).toBe(
      unownedRuntimeError("claude"),
    );
    await f.t.run(({ db }) => db.patch(f.conversation, retired));
    await f.t.mutation(api.executionBindings.registerExecutionDaemonBoot, {
      owner_device_id: machine,
      daemon_boot_id: `${boot}-next`,
      api_token: f.bearer,
      owned_agents: ["codex"],
    });
    expect((await f.inspect()).conversation?.session_error).toBeUndefined();
  },
);

test("a boot registration that changes nothing reads no session", async () => {
  const f = await launch("claude_code", ["claude"]);
  await f.claimStart();
  await f.publishReady(claudeHandle);
  const register = (ownedAgents: OwnedAgent[]) =>
    f.t.run(async (ctx) => {
      const counted = countDatabaseReads(ctx.db);
      await registerExecutionDaemonBootInDb(
        { ...ctx, db: counted.db } as never,
        f.owner,
        { ownerDeviceId: machine, daemonBootId: boot, ownedAgents, now: 1 },
      );
      return counted.reads;
    });
  expect(await register(["claude"])).not.toContain(
    "conversation_execution_heads",
  );
  expect(await register(["codex"])).toContain("conversation_execution_heads");
  expect((await f.inspect()).conversation?.session_error).toBe(
    unownedRuntimeError("claude"),
  );
});
