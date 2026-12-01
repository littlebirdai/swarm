import { registerFixtureBoot } from "../test-helpers/execution-boot.testkit";
import {
  afterEach,
  beforeEach,
  jest,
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
import { asUser, requireFixture } from "../test-helpers/database.testkit";
import { edgePromptFixture } from "../test-helpers/edge-prompt.testkit";
import {
  boot,
  machine,
  ownedRuntimeCapabilities,
  setupRunLease,
  start,
} from "../test-helpers/run-lease.testkit";
import {
  observed,
  steerDeliveryFixture,
} from "../test-helpers/steer-delivery.testkit";
import { api, internal } from "./_generated/api";
import { syncSessionStart } from "./lib/sessionStarts";

const ownedHandle =
  OWNED_RUNTIMES.codex.checkpointPrefix +
  JSON.stringify({
    threadId: "thr_owned_gap_traces",
    sandbox: "read-only",
    approvalPolicy: "on-request",
  });
const caps = ownedRuntimeCapabilities();

type Fixture = Awaited<ReturnType<typeof setupRunLease>>;

async function makeOwned(f: Fixture) {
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

test("T22 observed: a safety block prevents claim and ready publication", async () => {
  const f = await requestedSession();
  await f.t.run(async ({ db }) => {
    await db.patch(f.conversation, { pending_api_error_kind: "safety" });
    await syncSessionStart(db, f.conversation);
  });
  expect(await claimStart(f, "t22-op")).toMatchObject({
    state: "busy",
    failure: { code: "SAFETY_BLOCKED" },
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
      runtime_id: "thr_safety_blocked",
      operation_id: "t22-op",
      applied_configuration_revision: 1,
      protocol_version: 1,
      capabilities: caps,
      api_token: f.bearer,
    },
  );
  expect(published).toMatchObject({ accepted: false, reason: "safety" });
  expect((await f.t.run(({ db }) => db.get(f.binding)))?.state).toBe(
    "requested",
  );
});

for (const outcome of ["failed-before-effect", "ambiguous"] as const) {
  test(`T23: a start ${outcome} outcome after a kill respects the proof boundary`, async () => {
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
      outcome === "ambiguous" ? "start-ambiguous" : "stopped",
    );
    expect(state.head?.current_epoch).toBe(outcome === "ambiguous" ? 1 : 2);
  });
}

test("T28 observed: deleting a conversation by session id purges its execution rows", async () => {
  const f = await setupOwnedSession();
  await f.claim("t28-claim");
  await f.t.run(({ db }) =>
    db.patch(f.conversation, { session_id: "sess-t28-delete" }),
  );
  jest.useFakeTimers();
  try {
    const result = await f.t.mutation(
      internal.cleanup.deleteConversationBySessionId,
      {
        session_id: "sess-t28-delete",
      },
    );
    expect(result).toMatchObject({ found: true, done: true });
    await f.t.finishAllScheduledFunctions(() => jest.runOnlyPendingTimers());
  } finally {
    jest.useRealTimers();
  }
  const left = await f.t.run(async ({ db }) => ({
    conv: await db.get(f.conversation),
    bindings: await db.query("execution_bindings").collect(),
    leases: await db.query("run_leases").collect(),
    heads: await db.query("conversation_execution_heads").collect(),
  }));
  expect(left.conv).toBeNull();
  expect(left.bindings).toHaveLength(0);
  expect(left.leases).toHaveLength(0);
  expect(left.heads).toHaveLength(0);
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

  test("T25 observed: restarting an owned session with an open prompt finishes the pending answer", async () => {
    const { f, id } = await ownedPrompt();
    await asUser(f.t, f.owner).mutation(api.sessionRestart.restartSession, {
      conversation_id: f.conversation,
    });
    const head = await f.t.run(({ db }) => db.get(f.head));
    expect(head?.restart_generation).toBe(1);
    const rows = await f.rows();
    expect(rows).toMatchObject([{ _id: id }]);
    expect(rows[0]?.finished_at).toBeDefined();
  });

  test("T26 observed: a turn end appended after an answer clears the open turn but finishes the pending answer", async () => {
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
    expect(rows[0]?.finished_at).toBeDefined();
  });

  test("T29 observed: releasing the run lease finishes the pending prompt answer", async () => {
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
    expect(rows[0]?.finished_at).toBeDefined();
  });

  test("T27 observed: takeOverSteer refuses a killed session while it still holds a lease", async () => {
    const f = await steerDeliveryFixture();
    await f.t.run(async ({ db }) => {
      const binding = (await db.get(f.binding))!;
      await db.patch(f.binding, {
        capabilities: [
          ...requireFixture(binding.capabilities, "binding capabilities"),
          TAKEOVER_FENCE_CAPABILITY,
        ],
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
    expect(taken.status).toBe("refused");
  });
});
