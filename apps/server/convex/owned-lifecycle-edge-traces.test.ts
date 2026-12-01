import { registerFixtureBoot } from "../test-helpers/execution-boot.testkit";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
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
import {
  abandonAmbiguousAndResendInDb,
  EXECUTION_PROTOCOL_CAPABILITIES,
  markDeliveryAmbiguousInDb,
  startDeliveryInDb,
} from "./executionBindings";
import { sessionStartOf, syncSessionStart } from "./lib/sessionStarts";

beforeEach(() => {
  setSystemTime(new Date(start));
});
afterEach(() => {
  setSystemTime();
});

const ownedHandle =
  OWNED_RUNTIMES.codex.checkpointPrefix +
  JSON.stringify({
    threadId: "thr_owned_edge_traces",
    sandbox: "read-only",
    approvalPolicy: "on-request",
  });
const caps = [...EXECUTION_PROTOCOL_CAPABILITIES, STEER_BATON_CAPABILITY];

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

function kill(f: Fixture, markCompleted = true) {
  return asUser(f.t, f.owner).mutation(api.sessionRestart.killSession, {
    conversation_id: f.conversation,
    mark_completed: markCompleted,
  });
}

function stopMarkers(f: Fixture) {
  return f.t.run(async ({ db }) => {
    const conv = await db.get(f.conversation);
    const card = await sessionStartOf(db, f.conversation);
    return {
      killed: conv?.inbox_killed_at !== undefined,
      dismissed: conv?.inbox_dismissed_at !== undefined,
      stopped: card?.execution_stopped === true,
      status: conv?.status,
    };
  });
}

async function ownedPrompt() {
  const f = await edgePromptFixture();
  await makeOwned(f);
  return f;
}

async function takeoverFixture() {
  const f = await steerDeliveryFixture();
  await f.t.run(async ({ db }) => {
    const binding = (await db.get(f.binding))!;
    await db.patch(f.binding, {
      capabilities: [...binding.capabilities, TAKEOVER_FENCE_CAPABILITY],
    });
  });
  return f;
}

test("T49 observed: publishRuntimeDisposition after the lease is released throws STALE_RUN_LEASE", async () => {
  const f = await setupOwnedSession();
  const grant = await f.claim("t49-claim");
  if (grant.status !== "granted") throw new Error("Expected a grant");
  await f.t.mutation(
    internal.edgeRunLease.release,
    f.requestFence(grant.fencing_token),
  );
  await expect(
    f.t.mutation(api.executionBindings.publishRuntimeDisposition, {
      conversation_id: f.conversation,
      epoch: 1,
      configuration_revision: 1,
      owner_device_id: machine,
      daemon_boot_id: boot,
      runtime_id: "runtime",
      disposition: "stopped",
      reason: "the runtime exited",
      api_token: f.bearer,
      fencing_token: grant.fencing_token,
    }),
  ).rejects.toThrow("STALE_RUN_LEASE");
});

async function ambiguousAfterKill() {
  const f = await setupOwnedSession();
  const grant = await f.claim("t51-claim");
  if (grant.status !== "granted") throw new Error("Expected a grant");
  const delivered = await f.deliver(grant.fencing_token);
  if (delivered.state !== "claimed") throw new Error("Expected a claim");
  const permit = {
    ...delivered.permit,
    conversationId: f.conversation,
    conversationSequence: Number(delivered.permit.conversationSequence),
    fencingToken: grant.fencing_token,
    now: Date.now(),
  };
  await f.t.run((ctx) => startDeliveryInDb(ctx, f.owner, permit));
  await f.t.run((ctx) =>
    markDeliveryAmbiguousInDb(ctx, f.owner, {
      ...permit,
      failureCode: "uncertain",
      failureMessage: "unknown outcome",
    }),
  );
  await kill(f);
  return { f, permit };
}

test("T52 observed: publishReadyBinding with a stale epoch on a stopped conversation answers conversation-stopped", async () => {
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
  const claimArgs = {
    conversation_id: f.conversation,
    epoch: 1,
    owner_device_id: machine,
    daemon_boot_id: boot,
    configuration_revision: 1,
    protocol_version: 1,
    required_capabilities: caps,
    proposed_operation_id: "t52-op",
    api_token: f.bearer,
  };
  expect(
    await f.t.mutation(api.executionBindings.claimExecutionStart, claimArgs),
  ).toMatchObject({ state: "claimed" });
  await kill(f);
  const publish = () =>
    f.t.mutation(api.executionBindings.publishReadyBinding, {
      conversation_id: f.conversation,
      epoch: 1,
      requested_agent: "codex",
      actual_agent: "codex",
      transport: "app-server",
      handle: ownedHandle,
      owner_device_id: machine,
      daemon_boot_id: boot,
      runtime_id: "thr_stale_epoch",
      operation_id: "t52-op",
      applied_configuration_revision: 1,
      protocol_version: 1,
      capabilities: caps,
      api_token: f.bearer,
    });
  expect(await publish()).toEqual({
    accepted: false,
    reason: "conversation-stopped",
  });
  expect((await f.t.run(({ db }) => db.get(f.head)))?.current_epoch).toBe(2);
  expect(await publish()).toEqual({
    accepted: false,
    reason: "conversation-stopped",
  });
});

test("T54 observed: after a persistent kill the requeue settle replays as duplicate within the lease and stale after release", async () => {
  const f = await setupOwnedSession();
  await f.t.run(async ({ db }) => {
    await db.patch(f.conversation, { persistent: true });
    await syncSessionStart(db, f.conversation);
  });
  const grant = await f.claim("t54-claim");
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
  const delivery = {
    ...leaseFence,
    attempt_id: permit.attempt_id,
    delivery_id: permit.delivery_id,
    seq: permit.seq,
    intent: permit.intent,
    sender: permit.sender,
  };
  await f.t.mutation(internal.edgeDelivery.start, delivery);
  await kill(f, false);
  const settle = {
    ...delivery,
    outcome: "failed" as const,
    retryable: true,
    detail: "anchor killed mid delivery",
  };
  expect(await f.t.mutation(internal.edgeDelivery.settle, settle)).toEqual({
    v: 1,
    status: "recorded",
  });
  expect((await f.t.run(({ db }) => db.get(f.message)))?.delivery_status).toBe(
    "pending",
  );
  expect(await f.t.mutation(internal.edgeDelivery.settle, settle)).toEqual({
    v: 1,
    status: "duplicate",
  });
  await f.t.mutation(
    internal.edgeRunLease.release,
    f.requestFence(grant.fencing_token),
  );
  expect(await f.t.mutation(internal.edgeDelivery.settle, settle)).toEqual({
    v: 1,
    status: "stale",
  });
});

test("T55a observed: renewing the still-held run lease right after a kill answers stale", async () => {
  const f = await setupOwnedSession();
  const grant = await f.claim("t55-claim");
  if (grant.status !== "granted") throw new Error("Expected a grant");
  await kill(f);
  expect(
    await f.t.mutation(
      internal.edgeRunLease.renew,
      f.requestFence(grant.fencing_token),
    ),
  ).toMatchObject({ status: "stale" });
});

test("T55b observed: claiming a run lease after a kill answers stale", async () => {
  const f = await setupOwnedSession();
  const grant = await f.claim("t55b-claim");
  if (grant.status !== "granted") throw new Error("Expected a grant");
  await f.t.mutation(
    internal.edgeRunLease.release,
    f.requestFence(grant.fencing_token),
  );
  await kill(f);
  expect((await f.claim("t55b-after-kill")).status).toBe("stale");
});
