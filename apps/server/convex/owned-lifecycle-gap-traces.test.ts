import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import { OWNED_RUNTIMES } from "@codecast/agent-clients/executionBinding";
import {
  STEER_BATON_CAPABILITY,
  TAKEOVER_FENCE_CAPABILITY,
} from "@codecast/edge-contract";
import { asUser } from "../test-helpers/database.testkit";
import { edgePromptFixture } from "../test-helpers/edge-prompt.testkit";
import {
  boot,
  machine,
  setupRunLease,
  start,
} from "../test-helpers/run-lease.testkit";
import {
  observed,
  steerDeliveryFixture,
} from "../test-helpers/steer-delivery.testkit";
import { api, internal } from "./_generated/api";
import { EXECUTION_PROTOCOL_CAPABILITIES } from "./executionBindings";
import { syncSessionStart } from "./lib/sessionStarts";

const ownedHandle =
  OWNED_RUNTIMES.codex.checkpointPrefix +
  JSON.stringify({
    threadId: "thr_owned_gap_traces",
    sandbox: "read-only",
    approvalPolicy: "on-request",
  });
const caps = [...EXECUTION_PROTOCOL_CAPABILITIES, STEER_BATON_CAPABILITY];

type Fixture = Awaited<ReturnType<typeof setupRunLease>>;

async function makeOwned(f: Fixture) {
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
}

async function setupOwnedSession() {
  const f = await setupRunLease();
  await makeOwned(f);
  return f;
}

function kill(f: Fixture) {
  return asUser(f.t, f.owner).mutation(api.sessionRestart.killSession, {
    conversation_id: f.conversation,
    mark_completed: true,
  });
}

function claimStart(f: Fixture, operationId: string) {
  return f.t.mutation(api.executionBindings.claimExecutionStart, {
    conversation_id: f.conversation,
    epoch: 1,
    owner_device_id: machine,
    daemon_boot_id: boot,
    configuration_revision: 1,
    protocol_version: 1,
    required_capabilities: caps,
    proposed_operation_id: operationId,
    api_token: f.bearer,
  });
}

async function requestedSession() {
  const f = await setupOwnedSession();
  await f.t.run(({ db }) =>
    db.patch(f.binding, {
      state: "requested",
      actual_agent: undefined,
      runtime_id: undefined,
      handle: undefined,
      operation_id: undefined,
      applied_configuration_revision: undefined,
    }),
  );
  return f;
}

function startOutcome(f: Fixture, operationId: string) {
  return {
    conversation_id: f.conversation,
    epoch: 1,
    owner_device_id: machine,
    daemon_boot_id: boot,
    configuration_revision: 1,
    operation_id: operationId,
    failure_code: "spawn-failed",
    failure_message: "the runtime did not start",
    failure_retryable: false,
    api_token: f.bearer,
  };
}

test("T22 observed: a safety-blocked owned session still claims a start and publishes ready", async () => {
  const f = await requestedSession();
  await f.t.run(async ({ db }) => {
    await db.patch(f.conversation, { pending_api_error_kind: "safety" });
    await syncSessionStart(db, f.conversation);
  });
  expect(await claimStart(f, "t22-op")).toMatchObject({ state: "claimed" });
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
      runtime_id: "thr_safety_blocked",
      operation_id: "t22-op",
      applied_configuration_revision: 1,
      protocol_version: 1,
      capabilities: caps,
      api_token: f.bearer,
    },
  );
  expect(published).toMatchObject({ accepted: true });
  expect((await f.t.run(({ db }) => db.get(f.binding)))?.state).toBe("ready");
});

for (const outcome of ["failed-before-effect", "ambiguous"] as const) {
  test(`T23 observed: a start ${outcome} outcome after a kill is written and the epoch stays the same`, async () => {
    const f = await requestedSession();
    expect(await claimStart(f, "t23-op")).toMatchObject({ state: "claimed" });
    await kill(f);
    await f.t.mutation(
      outcome === "ambiguous"
        ? api.executionBindings.publishStartAmbiguous
        : api.executionBindings.publishStartFailedBeforeEffect,
      startOutcome(f, "t23-op"),
    );
    const state = await f.t.run(async ({ db }) => ({
      binding: await db.get(f.binding),
      head: await db.get(f.head),
    }));
    expect(state.binding?.state).toBe(
      outcome === "ambiguous"
        ? "start-ambiguous"
        : "start-failed-before-effect",
    );
    expect(state.head?.current_epoch).toBe(1);
  });
}

test("T24 observed: a close that stops an idle owned session inserts a legacy kill_session command", async () => {
  const f = await setupOwnedSession();
  await f.t.run(async ({ db }) => {
    await db.delete(f.message);
    await db.patch(f.conversation, {
      session_id: "sess-t24-close",
      message_count: 1,
      has_pending_messages: false,
    });
    await db.insert("messages", {
      conversation_id: f.conversation,
      role: "user",
      content: "hello",
      message_uuid: "msg-t24-1",
      timestamp: Date.now(),
    });
  });
  const closedAt = Date.now();
  await asUser(f.t, f.owner).mutation(api.dispatch.dispatch, {
    action: "closeSession",
    args: [f.conversation],
    patches: {
      conversations: { [f.conversation]: { inbox_dismissed_at: closedAt } },
    },
  });
  const state = await f.t.run(async ({ db }) => ({
    conv: await db.get(f.conversation),
    kills: (await db.query("daemon_commands").collect()).filter(
      (cmd) => cmd.command === "kill_session",
    ),
  }));
  expect(state.conv?.inbox_dismissed_at).toBe(closedAt);
  expect(state.kills).toHaveLength(1);
  expect(JSON.parse(state.kills[0]!.args)).toMatchObject({
    conversation_id: f.conversation,
    keep_workspace: true,
  });
});

test("T28 observed: deleting a conversation by session id leaves its execution rows in place", async () => {
  const f = await setupOwnedSession();
  await f.claim("t28-claim");
  await f.t.run(({ db }) =>
    db.patch(f.conversation, { session_id: "sess-t28-delete" }),
  );
  const result = await f.t.mutation(
    internal.cleanup.deleteConversationBySessionId,
    { session_id: "sess-t28-delete" },
  );
  expect(result).toMatchObject({ found: true, done: true });
  const left = await f.t.run(async ({ db }) => ({
    conv: await db.get(f.conversation),
    bindings: await db.query("execution_bindings").collect(),
    leases: await db.query("run_leases").collect(),
    heads: await db.query("conversation_execution_heads").collect(),
  }));
  expect(left.conv).toBeNull();
  expect(left.bindings).toHaveLength(1);
  expect(left.leases).toHaveLength(1);
  expect(left.heads).toHaveLength(1);
});

describe("prompt and steer gap traces", () => {
  beforeEach(() => {
    setSystemTime(new Date(start));
  });
  afterEach(() => {
    setSystemTime();
  });

  async function ownedPrompt() {
    const f = await edgePromptFixture();
    await makeOwned(f);
    const id = await f.answer();
    return { f, id };
  }

  test("T25 observed: restarting an owned session with an open prompt leaves the pending answer unfinished", async () => {
    const { f, id } = await ownedPrompt();
    await asUser(f.t, f.owner).mutation(api.sessionRestart.restartSession, {
      conversation_id: f.conversation,
    });
    const head = await f.t.run(({ db }) => db.get(f.head));
    expect(head?.restart_generation).toBe(1);
    const rows = await f.rows();
    expect(rows).toMatchObject([{ _id: id }]);
    expect(rows[0]?.finished_at).toBeUndefined();
  });

  test("T26 observed: a turn end appended after an answer clears the open turn but leaves the pending answer unfinished", async () => {
    const { f, id } = await ownedPrompt();
    await f.append([
      {
        ...f.base,
        seq: 3,
        kind: "turn.ended",
        body: { reason: "interrupted" },
      },
    ]);
    const projection = await f.t.run(({ db }) =>
      db
        .query("run_turn_projections")
        .withIndex("by_conversation_run", (q) =>
          q.eq("conversation_id", f.conversation).eq("run", 1),
        )
        .unique(),
    );
    expect(projection?.open_turn).toBeNull();
    const rows = await f.rows();
    expect(rows).toMatchObject([{ _id: id }]);
    expect(rows[0]?.finished_at).toBeUndefined();
  });

  test("T29 observed: releasing the run lease leaves a pending prompt answer unfinished", async () => {
    const f = await edgePromptFixture();
    const id = await f.answer();
    expect(
      await f.t.mutation(
        internal.edgeRunLease.release,
        f.requestFence(f.lease.fencing_token),
      ),
    ).toMatchObject({ status: "released" });
    const rows = await f.rows();
    expect(rows).toMatchObject([{ _id: id }]);
    expect(rows[0]?.finished_at).toBeUndefined();
  });

  test("T27 observed: takeOverSteer right after a kill with the lease still held is granted", async () => {
    const f = await steerDeliveryFixture();
    await f.t.run(async ({ db }) => {
      const binding = (await db.get(f.binding))!;
      await db.patch(f.binding, {
        capabilities: [...binding.capabilities, TAKEOVER_FENCE_CAPABILITY],
      });
    });
    await kill(f);
    const conv = await f.t.run(({ db }) => db.get(f.conversation));
    expect(conv?.inbox_killed_at).toBeGreaterThan(0);
    const taken = await asUser(f.t, f.other).mutation(
      api.collab.takeOverSteer,
      {
        conversation_id: f.conversation,
        expected: observed,
        expected_holder: f.owner,
        expected_token: null,
      },
    );
    expect(taken.status).toBe("granted");
  });
});
