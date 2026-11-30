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
import {
  publishStartOutcomeInDb,
  registerExecutionDaemonBootInDb,
} from "./lib/execution-daemon.state";
import { enqueuePendingMessage } from "./pendingMessages";
import { enrollLocalOwnedLaunch } from "./lib/fenced-session-launch.state";
import { unownedRuntimeError } from "./lib/unowned-boot.state";

const ownedCapabilities = [
  ...EXECUTION_PROTOCOL_CAPABILITIES,
  STEER_BATON_CAPABILITY,
];

async function launch(
  agent_type: "claude_code" | "codex",
  owned: OwnedAgent[],
  extra?: {
    isolated?: boolean;
    worktree_name?: string;
    stable_mode?: string;
    stable_exclude?: string[];
  },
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
          ...extra,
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

test("an isolated or named-worktree launch enrolls on the owned runtime with isolation target", async () => {
  const isolated = await launch("claude_code", ["codex", "claude"], {
    isolated: true,
    worktree_name: "wt-feature",
  });
  const state = await isolated.inspect();
  expect(state.conversation?.execution_protocol_state).toBe("fenced");
  expect(state.commands).toHaveLength(0);
  expect(state.bindings).toMatchObject([
    {
      requested_agent: "claude",
      transport: "sdk",
      isolation: { isolated: true, worktree_name: "wt-feature" },
    },
  ]);
});

test("an owned launch with start.prompt enrolls fenced and enqueues the prompt", async () => {
  const f = await setupRunLease();
  await f.t.run(async ({ db }) => {
    await fixtureRows(db, "owned prompt enrollment").device(f.owner, {
      device_id: machine,
      last_seen: Date.now(),
      local_project_roots: ["/fixture"],
    });
  });
  await f.t.mutation(api.executionBindings.registerExecutionDaemonBoot, {
    owner_device_id: machine,
    daemon_boot_id: boot,
    api_token: f.bearer,
    owned_agents: ["claude"],
  });
  const convId = await f.t.run(async ({ db }) => {
    const id = await fixtureRows(db, "owned prompt conv").conversation(
      f.owner,
      {
        agent_type: "claude_code",
        project_path: "/fixture",
        status: "active",
      },
    );
    const outcome = await enrollLocalOwnedLaunch({ db } as any, f.owner, {
      conversationId: id,
      agentType: "claude",
      projectPath: "/fixture",
      targetDeviceId: machine,
      prompt: "Ship the fix",
      createdAt: Date.now(),
    });
    expect(outcome).toBe("enrolled");
    return id;
  });
  const pending = await f.t.run(async ({ db }) => ({
    conversation: await db.get(convId),
    messages: await db
      .query("pending_messages")
      .filter((q) => q.eq(q.field("conversation_id"), convId))
      .collect(),
    commands: await db.query("daemon_commands").collect(),
  }));
  expect(pending.conversation?.execution_protocol_state).toBe("fenced");
  expect(pending.commands).toHaveLength(0);
  expect(pending.messages).toMatchObject([
    {
      content: "Ship the fix",
      delivery_protocol_version: 1,
    },
  ]);
});

test("an owned launch carries stable_mode, stable_exclude, and cc_account on the fenced target", async () => {
  const f = await setupRunLease();
  await f.t.run(async ({ db }) => {
    await fixtureRows(db, "owned cc_account").device(f.owner, {
      device_id: machine,
      last_seen: Date.now(),
      local_project_roots: ["/fixture"],
    });
  });
  await f.t.mutation(api.executionBindings.registerExecutionDaemonBoot, {
    owner_device_id: machine,
    daemon_boot_id: boot,
    api_token: f.bearer,
    owned_agents: ["claude"],
  });
  const convId = await f.t.run(async ({ db }) => {
    const id = await fixtureRows(db, "owned cc_account conv").conversation(
      f.owner,
      {
        agent_type: "claude_code",
        project_path: "/fixture",
        status: "active",
      },
    );
    const outcome = await enrollLocalOwnedLaunch({ db } as any, f.owner, {
      conversationId: id,
      agentType: "claude",
      projectPath: "/fixture",
      targetDeviceId: machine,
      ccAccount: "work-account",
      stableMode: "team",
      stableExclude: ["CLAUDE.md"],
      createdAt: Date.now(),
    });
    expect(outcome).toBe("enrolled");
    return id;
  });
  const row = await f.t.run(async ({ db }) => ({
    conversation: await db.get(convId),
    bindings: await db
      .query("execution_bindings")
      .filter((q) => q.eq(q.field("conversation_id"), convId))
      .collect(),
    commands: await db.query("daemon_commands").collect(),
  }));
  expect(row.commands).toHaveLength(0);
  expect(row.conversation?.execution_protocol_state).toBe("fenced");
  expect(row.bindings).toMatchObject([
    {
      isolation: {
        cc_account: "work-account",
        stable_mode: "team",
        stable_exclude: ["CLAUDE.md"],
      },
    },
  ]);
});

test("an owned launch with an invalid worktree_name returns failed and enqueuePendingMessage refuses to revive it", async () => {
  const f = await setupRunLease();
  await f.t.run(async ({ db }) => {
    await fixtureRows(db, "owned bad wt").device(f.owner, {
      device_id: machine,
      last_seen: Date.now(),
      local_project_roots: ["/fixture"],
    });
  });
  await f.t.mutation(api.executionBindings.registerExecutionDaemonBoot, {
    owner_device_id: machine,
    daemon_boot_id: boot,
    api_token: f.bearer,
    owned_agents: ["claude"],
  });
  const convId = await f.t.run(async ({ db }) => {
    const id = await fixtureRows(db, "owned bad wt conv").conversation(
      f.owner,
      {
        agent_type: "claude_code",
        project_path: "/fixture",
        status: "active",
      },
    );
    const outcome = await enrollLocalOwnedLaunch({ db } as any, f.owner, {
      conversationId: id,
      agentType: "claude",
      projectPath: "/fixture",
      targetDeviceId: machine,
      worktreeName: "../escape",
      prompt: "should not enqueue",
      createdAt: Date.now(),
    });
    expect(outcome).toBe("failed");
    const conv = await db.get(id);
    await expect(
      enqueuePendingMessage({ db } as any, conv, f.owner, {
        content: "follow-up",
        client_id: "follow-up-1",
      }),
    ).rejects.toThrow("Owned launch failed:");
    return id;
  });
  const row = await f.t.run(async ({ db }) => ({
    conversation: await db.get(convId),
    commands: await db.query("daemon_commands").collect(),
    messages: await db
      .query("pending_messages")
      .filter((q) => q.eq(q.field("conversation_id"), convId))
      .collect(),
  }));
  expect(row.commands).toHaveLength(0);
  expect(row.messages).toHaveLength(0);
  expect(row.conversation?.status).toBe("completed");
  expect(row.conversation?.session_error).toContain("Invalid worktree name");
});

test("a terminal failed owned start sets session_error and completed status, while retryable or persistent stays active", async () => {
  const retryable = await launch("codex", ["codex"]);
  expect(await retryable.claimStart()).toMatchObject({ state: "claimed" });
  await retryable.t.run(async ({ db }) => {
    await publishStartOutcomeInDb({ db } as any, retryable.owner, {
      conversationId: retryable.conversation,
      epoch: 1,
      ownerDeviceId: machine,
      daemonBootId: boot,
      configurationRevision: 1,
      operationId: "launch-operation",
      failureCode: "OWNED_CODEX_STOPPED",
      failureMessage: "Owned Codex pilot is stopped",
      failureRetryable: true,
      outcome: "start-failed-before-effect",
      now: Date.now(),
    });
  });
  expect((await retryable.inspect()).conversation?.status).toBe("active");

  const persistent = await launch("codex", ["codex"]);
  await persistent.t.run(async ({ db }) => {
    await db.patch(persistent.conversation, { persistent: true });
  });
  expect(await persistent.claimStart()).toMatchObject({ state: "claimed" });
  await persistent.t.run(async ({ db }) => {
    await publishStartOutcomeInDb({ db } as any, persistent.owner, {
      conversationId: persistent.conversation,
      epoch: 1,
      ownerDeviceId: machine,
      daemonBootId: boot,
      configurationRevision: 1,
      operationId: "launch-operation",
      failureCode: "OWNED_CODEX_START_AMBIGUOUS",
      failureMessage: "Codex 0.153.3 is below minimum",
      outcome: "start-ambiguous",
      now: Date.now(),
    });
  });
  const persistentState = await persistent.inspect();
  expect(persistentState.conversation?.status).toBe("active");
  expect(persistentState.conversation?.session_error).toContain("0.153.3");

  const terminal = await launch("codex", ["codex"]);
  expect(await terminal.claimStart()).toMatchObject({ state: "claimed" });
  await terminal.t.run(async ({ db }) => {
    const result = await publishStartOutcomeInDb(
      { db } as any,
      terminal.owner,
      {
        conversationId: terminal.conversation,
        epoch: 1,
        ownerDeviceId: machine,
        daemonBootId: boot,
        configurationRevision: 1,
        operationId: "launch-operation",
        failureCode: "OWNED_CODEX_START_AMBIGUOUS",
        failureMessage:
          "Codex app-server 0.153.3 is below the minimum supported version 0.153.4",
        outcome: "start-ambiguous",
        now: Date.now(),
      },
    );
    expect(result).toEqual({ accepted: true });
  });
  const state = await terminal.inspect();
  expect(state.conversation?.status).toBe("completed");
  expect(state.conversation?.session_error).toContain("0.153.3");
});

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

test("a boot with unsupported_agents fails new launches visibly without falling back to tmux", async () => {
  const f = await setupRunLease();
  await f.t.run(async ({ db }) => {
    await fixtureRows(db, "owned claude unsupported boot").device(f.owner, {
      device_id: machine,
      last_seen: Date.now(),
      local_project_roots: ["/fixture"],
    });
  });
  await f.t.mutation(api.executionBindings.registerExecutionDaemonBoot, {
    owner_device_id: machine,
    daemon_boot_id: boot,
    api_token: f.bearer,
    owned_agents: ["codex"],
    unsupported_agents: [
      {
        agent: "claude",
        message: "Claude Code 2.1.100 is below minimum 2.1.319",
      },
    ],
  });
  const conversation = (await asUser(f.t, f.owner).mutation(
    api.dispatch.dispatch,
    {
      action: "createSession",
      args: [
        {
          agent_type: "claude_code",
          project_path: "/fixture",
          session_id: "claude-unsupported-session",
          target_device_id: machine,
        },
      ],
    },
  )) as Id<"conversations">;
  const state = await f.t.run(async ({ db }) => ({
    conversation: await db.get(conversation),
    commands: await db.query("daemon_commands").collect(),
  }));
  expect(state.conversation?.status).toBe("completed");
  expect(state.conversation?.session_error).toContain(
    "Owned launch failed: Claude Code 2.1.100 is below minimum 2.1.319",
  );
  expect(state.commands).toHaveLength(0);
});

test("setSessionError refuses writes with a stale epoch", async () => {
  const f = await launch("claude_code", ["claude"]);
  await f.claimStart();
  await f.publishReady(claudeHandle);
  await f.t.mutation(api.conversationStatus.setSessionError, {
    conversation_id: f.conversation,
    error: "stale epoch failure",
    force: true,
    failed: true,
    epoch: 99,
    api_token: f.bearer,
  });
  expect((await f.inspect()).conversation?.session_error).toBeUndefined();
  expect((await f.inspect()).conversation?.status).toBe("active");

  await f.t.mutation(api.conversationStatus.setSessionError, {
    conversation_id: f.conversation,
    error: "current epoch failure",
    force: true,
    failed: true,
    epoch: 1,
    api_token: f.bearer,
  });
  expect((await f.inspect()).conversation?.session_error).toBe(
    "current epoch failure",
  );
  expect((await f.inspect()).conversation?.status).toBe("completed");
});
