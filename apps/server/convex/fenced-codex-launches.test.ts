import { cardPromptDigest } from "../test-helpers/approval-card-digest.testkit";
import { approvalCardId } from "../test-helpers/approval-policy.testkit";
import {
  fixtureExecutionWork,
  registerFixtureBoot,
} from "../test-helpers/execution-boot.testkit";
import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { OWNED_RUNTIMES } from "@codecast/agent-clients/executionBinding";
import {
  parseCommandsNextResponse,
  STEER_BATON_CAPABILITY,
} from "@codecast/edge-contract";
import { asUser } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import {
  boot,
  machine,
  ownedRuntimeCapabilities,
  setupRunLease,
} from "../test-helpers/run-lease.testkit";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { EXECUTION_PROTOCOL_CAPABILITIES } from "./executionBindings";
import { subagentEnded } from "./subagentFleet";
beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
});

const project_path = "/fixture";
const paths = [
  "quick",
  "task",
  "role",
  "CLI spawn",
  "composer first send",
  "start with prompt",
] as const;

async function fixture(path: (typeof paths)[number], optedIn = true) {
  const f = await setupRunLease();
  const role_id = await f.t.run(async ({ db }) => {
    const rows = fixtureRows(db, "local launch routes");
    await rows.device(f.owner, {
      device_id: machine,
      last_seen: Date.now(),
      local_project_roots: [project_path],
    });
    await rows.task(f.owner, {
      short_id: "ct-launch",
      workspace: `user:${f.owner}`,
      title: "Launch task",
      project_path,
    });
    return await rows.role(f.owner, { short_id: "or-launch" });
  });
  const register = (daemon_boot_id: string) =>
    registerFixtureBoot(f.t, {
      owner_device_id: machine,
      daemon_boot_id,
      owned_agents: optedIn ? ["codex"] : [],
      api_token: f.bearer,
    });
  await register(boot);
  const viewer = asUser(f.t, f.owner);
  let conversation: Id<"conversations">;
  switch (path) {
    case "quick":
      conversation = await viewer.mutation(
        api.conversationLifecycle.createQuickSession,
        { agent_type: "codex", project_path },
      );
      break;
    case "task":
      conversation = (
        await viewer.mutation(api.taskSpawn.assignToAgent, {
          agent_type: "codex",
          short_id: "ct-launch",
        })
      ).conversationId;
      break;
    case "role":
      conversation = (
        await viewer.mutation(api.orgRoles.provision, {
          role_id,
          agent_type: "codex",
          project_path,
        })
      ).conversation_id;
      break;
    case "CLI spawn":
      conversation = (
        await f.t.mutation(api.spawn.createSessionFromCli, {
          api_token: f.bearer,
          agent_type: "codex",
          project_path,
          prompt: "Start work",
        })
      ).conversation_id;
      break;
    case "composer first send":
      conversation = (await viewer.mutation(api.dispatch.dispatch, {
        action: "createSession",
        args: [
          { agent_type: "codex", project_path, session_id: "local-first-send" },
        ],
      })) as Id<"conversations">;
      break;
    case "start with prompt":
      conversation = (
        await viewer.mutation(api.users.startSession, {
          agent_type: "codex",
          project_path,
          prompt: "Start work",
        })
      ).conversation_id;
      break;
  }
  return { ...f, viewer, conversation, register };
}

test.each([...paths])(
  "%s starts fenced and preserves its attempt and prompt replay after reconnect",
  async (path) => {
    const f = await fixture(path);
    const read = () =>
      f.t.run(async ({ db }) => ({
        row: await db.get(f.conversation),
        commands: await db.query("daemon_commands").collect(),
        pending: await db
          .query("pending_messages")
          .withIndex("by_conversation_id", (q) =>
            q.eq("conversation_id", f.conversation),
          )
          .collect(),
      }));
    const created = await read();
    expect(created.row).toMatchObject({
      execution_protocol_state: "fenced",
      owner_device_id: machine,
    });
    expect(created.commands).toEqual([]);
    if (path === "quick" || path === "composer first send") {
      const send = {
        conversation_id: f.conversation,
        command_id: "composer",
        client_id: "composer",
        content: "Begin",
      };
      const first = await f.viewer.mutation(
        api.pendingMessages.sendMessageV2,
        send,
      );
      expect(
        await f.viewer.mutation(api.pendingMessages.sendMessageV2, send),
      ).toEqual(first);
    }
    const [first, ...rest] = (await read()).pending;
    expect(rest).toEqual([]);
    expect(first).toMatchObject({
      conversation_sequence: 1,
      execution_epoch: 1,
      delivery_status: "pending",
    });
    expect(first!.delivery_id).toBe(first!.client_id);

    const capabilities = ownedRuntimeCapabilities();
    const context = {
      conversation_id: f.conversation,
      api_token: f.bearer,
      owner_device_id: machine,
      epoch: 1,
      protocol_version: 1,
    };
    const claimStart = (daemon_boot_id: string) =>
      f.t.mutation(api.executionBindings.claimExecutionStart, {
        ...context,
        configuration_revision: 1,
        required_capabilities: capabilities,
        daemon_boot_id,
        proposed_operation_id: "launch",
      });
    expect(await claimStart(boot)).toMatchObject({ state: "claimed" });
    expect(
      await f.t.mutation(api.executionBindings.publishReadyBinding, {
        ...context,
        daemon_boot_id: boot,
        capabilities,
        operation_id: "launch",
        requested_agent: "codex",
        actual_agent: "codex",
        transport: "app-server",
        runtime_id: "thread",
        handle: OWNED_RUNTIMES.codex.checkpointPrefix + '{"threadId":"thread"}',
        applied_configuration_revision: 1,
      }),
    ).toMatchObject({ accepted: true });

    const claim = async (bootId: string) => {
      const lease = await f.t.mutation(internal.edgeRunLease.claim, {
        bearer: f.bearer,
        conversation_id: f.conversation,
        machine,
        boot: bootId,
        claim_id: bootId,
      });
      if (lease.status !== "granted") throw Error(JSON.stringify(lease));
      return {
        v: 1 as const,
        bearer: f.bearer,
        session: f.conversation,
        run: 1,
        fencing_token: lease.fencing_token,
      };
    };
    const firstLease = await claim(boot);
    const permit = await f.t.mutation(internal.edgeDelivery.next, firstLease);
    if (permit.status !== "permit") throw Error(JSON.stringify(permit));
    const delivery = {
      ...firstLease,
      attempt_id: permit.attempt_id,
      delivery_id: permit.delivery_id,
      seq: permit.seq,
      intent: permit.intent,
      sender: permit.sender,
    };
    expect(
      await f.t.mutation(internal.edgeDelivery.start, delivery),
    ).toMatchObject({ status: "started" });
    expect(
      await f.t.mutation(internal.edgeDelivery.settle, {
        ...delivery,
        outcome: "in_doubt",
      }),
    ).toMatchObject({ status: "recorded" });
    await f.viewer.mutation(api.users.resumeSession, {
      conversation_id: f.conversation,
    });
    expect((await read()).commands).toEqual([]);
    expect((await read()).pending[0]?.delivery_status).toBe("ambiguous");

    expect(
      await f.t.mutation(internal.edgeRunLease.release, {
        bearer: f.bearer,
        conversation_id: f.conversation,
        run: 1,
        fencing_token: firstLease.fencing_token,
      }),
    ).toMatchObject({ status: "released" });
    const nextBoot = "replacement";
    await f.register(nextBoot);
    expect(await claimStart(nextBoot)).toMatchObject({
      state: "ready",
      binding: { runtimeId: "thread" },
    });
    const work = await fixtureExecutionWork(f.t, {
      owner_device_id: machine,
      api_token: f.bearer,
      protocol_version: 1,
      daemon_boot_id: nextBoot,
      capabilities: [...EXECUTION_PROTOCOL_CAPABILITIES],
    });
    expect(work).toContainEqual(
      expect.objectContaining({
        conversationId: f.conversation,
        resumeGeneration: 1,
      }),
    );
    const lease = await claim(nextBoot);
    expect(await f.t.mutation(internal.edgeDelivery.next, lease)).toMatchObject(
      {
        status: "permit",
        attempt_id: permit.attempt_id,
        delivery_id: permit.delivery_id,
        state: "started",
      },
    );
    await expect(
      f.t.mutation(internal.edgeDelivery.settle, {
        ...delivery,
        fencing_token: lease.fencing_token,
        outcome: "applied",
      }),
    ).rejects.toThrow("resolution_evidence_required");

    const event = {
      v: 1,
      session: f.conversation,
      run: 1,
      source: "provider",
      turn: "turn",
      at: Date.now(),
    };
    expect(
      await f.t.mutation(internal.edgeRunLease.append, {
        bearer: f.bearer,
        conversation_id: f.conversation,
        run: 1,
        fencing_token: lease.fencing_token,
        events_json: JSON.stringify([
          { ...event, seq: 1, kind: "turn.started", body: {} },
          {
            ...event,
            seq: 2,
            kind: "prompt.opened",
            body: { prompt_id: "permission", kind: "permission" },
          },
        ]),
      }),
    ).toMatchObject({ status: "appended" });
    const result = await f.t.mutation(api.approvalDecisions.decide, {
      api_token: f.bearer,
      conversation_id: f.conversation,
      run_id: "fenced:1",
      fencing_token: lease.fencing_token,
      request_key: "request",
      stage: "provider_asked",
      kind: "permission",
      aspects: [
        {
          class: "plain",
          permission: "bash",
          patterns: ["git status"],
          always: ["git status"],
        },
      ],
      tool_name: "Bash",
      arguments_preview: "git status",
      fenced_prompt_id: "permission",
      fenced_prompt_turn_id: "turn",
    });
    const cardId = approvalCardId(result);
    expect(
      await f.viewer.mutation(api.approvalDecisions.answer, {
        card_id: cardId,
        prompt_digest: await cardPromptDigest(f.t, cardId),
        remember: false,
        answer: { type: "allow" },
      }),
    ).toMatchObject({ status: "accepted" });
    const row = await f.t.run(({ db }) =>
      db.query("edge_prompt_answers").unique(),
    );
    if (!row) throw Error("Expected a queued answer");
    const command_id = row._id;
    const post = async (operation: string, input: object) => {
      const response = await f.t.fetch(`/edge/v1/${operation}`, {
        method: "POST",
        headers: { authorization: `Bearer ${f.bearer}` },
        body: JSON.stringify(input),
      });
      return await response.json();
    };
    const machineScope = { v: 1, machine, boot: nextBoot };
    const response = parseCommandsNextResponse(
      await post("commands.next", machineScope),
    );
    if (!response.ok || response.value.status !== "command")
      throw Error(JSON.stringify(response));
    expect(response.value.command_id).toBe(command_id);
    const disposition = {
      ...machineScope,
      command_id,
      claim: response.value.claim,
      outcome: "completed",
      output: null,
    };
    expect(await post("commands.result", disposition)).toMatchObject({
      status: "recorded",
    });
    expect(await post("commands.result", disposition)).toMatchObject({
      status: "duplicate",
    });
    expect(await post("commands.next", machineScope)).toMatchObject({
      status: "empty",
    });
  },
);

test.each([...paths])(
  "%s fails visibly when the boot does not accept owned Codex sessions",
  async (path) => {
    const f = await fixture(path, false);
    const { conversation, commands } = await f.t.run(async ({ db }) => ({
      conversation: await db.get(f.conversation),
      commands: await db.query("daemon_commands").collect(),
    }));
    expect(conversation?.execution_protocol_state).toBeUndefined();
    expect(
      commands.filter((cmd) => cmd.command === "start_session"),
    ).toHaveLength(0);
    expect(conversation?.session_error).toContain("Owned launch failed");
  },
);

async function fencedMergeWorker(ownerDeviceId = machine) {
  const f = await fixture("quick");
  const worker = await f.t.run(({ db }) =>
    fixtureRows(db, "merge back worker").conversation(f.owner, {
      parent_conversation_id: f.conversation,
      merge_back_on_done: true,
      worktree_path: "/worktree",
      owner_device_id: ownerDeviceId,
    }),
  );
  const settle = (outcome: "done" | "blocked" = "done") =>
    f.t.run(async (ctx) =>
      subagentEnded(ctx, await ctx.db.get(worker), outcome),
    );
  const report = (state: "conflict" | "merged", attempt?: number) =>
    f.t.mutation(api.subagentFleet.reportMergeBack, {
      api_token: f.bearer,
      conversation_id: worker,
      state,
      files: ["src/changed.ts"],
      ...(attempt !== undefined && { attempt }),
    });
  const messages = () =>
    f.t.run(({ db }) =>
      db
        .query("pending_messages")
        .withIndex("by_conversation_id", (q) =>
          q.eq("conversation_id", f.conversation),
        )
        .collect(),
    );
  const readWorker = () => f.t.run(({ db }) => db.get(worker));
  const attempts = () =>
    f.t.run(async ({ db }) =>
      (await db.query("daemon_commands").collect())
        .filter((job) => job.command === "merge_back")
        .map((job) => JSON.parse(job.args!).attempt),
    );
  return { worker, settle, report, messages, readWorker, attempts };
}

test("merge-back attempts started at the same time get distinct fenced delivery IDs", async () => {
  const f = await fencedMergeWorker();
  const now = Date.now();
  jest.setSystemTime(now);
  await f.settle();
  expect(await f.readWorker()).toMatchObject({
    merge_back: { state: "pending", at: now },
    merge_back_attempt: 1,
  });
  await f.report("conflict");
  const first = await f.messages();
  expect(first).toMatchObject([
    {
      from_conversation_id: f.worker,
      execution_epoch: 1,
      conversation_sequence: 1,
      delivery_status: "pending",
    },
  ]);
  expect(first[0]?.content).toContain("src/changed.ts");
  jest.setSystemTime(now + 1000);
  await f.report("conflict");
  expect(await f.messages()).toEqual(first);
  jest.setSystemTime(now);
  await f.settle();
  expect(await f.readWorker()).toMatchObject({
    merge_back: { state: "pending", at: now },
    merge_back_attempt: 2,
  });
  expect(await f.attempts()).toEqual([1, 2]);

  await f.report("conflict", 1);
  expect(await f.messages()).toEqual(first);
  expect(await f.readWorker()).toMatchObject({
    merge_back: { state: "pending" },
  });
  await f.report("merged", 2);
  await f.report("merged", 2);
  const next = await f.messages();
  expect(next).toHaveLength(2);
  expect(next[0]?.delivery_id).toBe(`merge-back:${f.worker}:attempt:1`);
  expect(next[1]).toMatchObject({
    conversation_sequence: 2,
    delivery_id: `merge-back:${f.worker}:attempt:2`,
  });
});

test.each([
  ["failed", "done", "different-device"],
  ["kept", "blocked", machine],
] as const)(
  "direct %s merge-backs at the same time have separate attempts",
  async (state, outcome, device) => {
    const f = await fencedMergeWorker(device);
    jest.setSystemTime(Date.now());
    await f.settle(outcome);
    await f.settle(outcome);
    expect(await f.readWorker()).toMatchObject({
      merge_back: { state },
      merge_back_attempt: 2,
    });
    expect((await f.messages()).map((row) => row.delivery_id)).toEqual([
      `merge-back:${f.worker}:attempt:1`,
      `merge-back:${f.worker}:attempt:2`,
    ]);
  },
);

test("adopting a fenced workspace anchor queues the role bootstrap", async () => {
  const f = await fixture("quick");
  const anchor = await f.t.run(async ({ db }) => {
    const bot = await fixtureRows(db, "fenced anchor identity").user({
      is_bot: true,
    });
    const id = await db.insert("anchors", {
      scope_type: "user",
      scope_user_id: f.owner,
      host_user_id: f.owner,
      bot_user_id: bot,
      conversation_id: f.conversation,
      status: "active",
      name: "Workspace anchor",
      created_at: Date.now(),
    });
    await db.patch(f.conversation, { anchor_id: id });
    return id;
  });

  await expect(
    f.viewer.mutation(api.orgRoles.provision, {
      role_id: "or-launch",
      adopt_conversation_id: f.conversation,
    }),
  ).resolves.toMatchObject({
    anchor_id: anchor,
    conversation_id: f.conversation,
    adopted: true,
  });
  const messages = await f.t.run(({ db }) =>
    db
      .query("pending_messages")
      .withIndex("by_conversation_id", (q) =>
        q.eq("conversation_id", f.conversation),
      )
      .collect(),
  );
  expect(messages).toMatchObject([
    {
      execution_epoch: 1,
      conversation_sequence: 1,
    },
  ]);
  expect(messages[0]?.client_id).toMatch(/^anchor-adopt:/);
  expect(messages[0]?.delivery_id).toBe(messages[0]?.client_id);
});

test("setSessionError with only_if_equals clears matching errors and preserves unrelated errors", async () => {
  const f = await fixture("quick");
  const pilotError =
    "Could not resume this session: the previous run still holds its lease.";

  await f.viewer.mutation(api.conversationStatus.setSessionError, {
    conversation_id: String(f.conversation),
    error: pilotError,
    force: true,
  });
  expect(
    (await f.t.run(({ db }) => db.get(f.conversation)))?.session_error,
  ).toBe(pilotError);

  await f.viewer.mutation(api.conversationStatus.setSessionError, {
    conversation_id: String(f.conversation),
    error: undefined,
    only_if_equals: pilotError,
    force: true,
  });
  expect(
    (await f.t.run(({ db }) => db.get(f.conversation)))?.session_error,
  ).toBeUndefined();

  await f.viewer.mutation(api.conversationStatus.setSessionError, {
    conversation_id: String(f.conversation),
    error: "Unrelated subsystem error",
    force: true,
  });
  await f.viewer.mutation(api.conversationStatus.setSessionError, {
    conversation_id: String(f.conversation),
    error: undefined,
    only_if_equals: pilotError,
    force: true,
  });
  expect(
    (await f.t.run(({ db }) => db.get(f.conversation)))?.session_error,
  ).toBe("Unrelated subsystem error");
});
