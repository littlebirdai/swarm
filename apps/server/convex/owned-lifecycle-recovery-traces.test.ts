import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { OWNED_RUNTIMES } from "@codecast/agent-clients/executionBinding";
import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import { asUser } from "../test-helpers/database.testkit";
import {
  device,
  moveDriverFixture,
  targetBoot,
} from "../test-helpers/move-driver.testkit";
import { finishMoveFiles } from "../test-helpers/move-files.testkit";
import {
  boot,
  machine,
  setupRunLease,
  start,
} from "../test-helpers/run-lease.testkit";
import { api, internal } from "./_generated/api";
import {
  claimNextDeliveryInDb,
  EXECUTION_PROTOCOL_CAPABILITIES,
  startDeliveryInDb,
} from "./executionBindings";
import { MOVE_FILES_POLL_MS } from "./lib/edge/device-move-files.state";
import { sessionStartOf, syncSessionStart } from "./lib/sessionStarts";

const ownedHandle =
  OWNED_RUNTIMES.codex.checkpointPrefix +
  JSON.stringify({
    threadId: "thr_owned_recovery_traces",
    sandbox: "read-only",
    approvalPolicy: "on-request",
  });
const caps = [...EXECUTION_PROTOCOL_CAPABILITIES, STEER_BATON_CAPABILITY];

type Fixture = Awaited<ReturnType<typeof setupRunLease>>;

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

function listWork(f: Fixture, daemonBootId = boot) {
  return f.t.query(api.executionBindings.listExecutionWork, {
    owner_device_id: machine,
    daemon_boot_id: daemonBootId,
    protocol_version: 1,
    capabilities: [...EXECUTION_PROTOCOL_CAPABILITIES],
    api_token: f.bearer,
    owned_agents: ["codex"],
  });
}

function kill(f: Fixture, markCompleted = true) {
  return asUser(f.t, f.owner).mutation(api.sessionRestart.killSession, {
    conversation_id: f.conversation,
    mark_completed: markCompleted,
  });
}

function restart(f: Fixture, requestId?: string) {
  return asUser(f.t, f.owner).mutation(api.sessionRestart.restartSession, {
    conversation_id: f.conversation,
    ...(requestId ? { request_id: requestId } : {}),
  });
}

function claimStart(
  f: Fixture,
  epoch: number,
  operationId: string,
  daemonBootId = boot,
) {
  return f.t.mutation(api.executionBindings.claimExecutionStart, {
    conversation_id: f.conversation,
    epoch,
    owner_device_id: machine,
    daemon_boot_id: daemonBootId,
    configuration_revision: 1,
    protocol_version: 1,
    required_capabilities: caps,
    proposed_operation_id: operationId,
    api_token: f.bearer,
  });
}

function publishReady(f: Fixture, epoch: number, operationId: string) {
  return f.t.mutation(api.executionBindings.publishReadyBinding, {
    conversation_id: f.conversation,
    epoch,
    requested_agent: "codex",
    actual_agent: "codex",
    transport: "app-server",
    handle: ownedHandle,
    owner_device_id: machine,
    daemon_boot_id: boot,
    runtime_id: `thr_epoch_${epoch}`,
    operation_id: operationId,
    applied_configuration_revision: 1,
    protocol_version: 1,
    capabilities: caps,
    api_token: f.bearer,
  });
}

async function startingSession(operationId: string) {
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
  expect(await claimStart(f, 1, operationId)).toMatchObject({
    state: "claimed",
  });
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

function epochState(f: Fixture) {
  return f.t.run(async ({ db }) => ({
    head: await db.get(f.head),
    bindings: await db
      .query("execution_bindings")
      .withIndex("by_conversation_epoch", (q) =>
        q.eq("conversation_id", f.conversation),
      )
      .collect(),
  }));
}

async function bootTransferSession(started: boolean) {
  const f = await setupOwnedSession();
  const grant = await f.claim("t01-old-boot");
  if (grant.status !== "granted") throw new Error("Expected a grant");
  const delivered = await f.deliver(grant.fencing_token);
  if (delivered.state !== "claimed") throw new Error("Expected a claim");
  const { permit } = delivered;
  if (started) {
    await f.t.run((ctx) =>
      startDeliveryInDb(ctx, f.owner, {
        ...permit,
        conversationId: f.conversation,
        conversationSequence: Number(permit.conversationSequence),
        fencingToken: grant.fencing_token,
        now: Date.now(),
      }),
    );
  }
  await f.t.run(async ({ db }) => {
    const projection = await db
      .query("run_turn_projections")
      .withIndex("by_conversation_run", (q) =>
        q.eq("conversation_id", f.conversation).eq("run", 1),
      )
      .unique();
    if (!projection) throw new Error("Expected a turn projection");
    await db.patch(projection._id, {
      turn_ids: ["turn-old-boot"],
      open_turn: { id: "turn-old-boot", prompt_ids: [] },
    });
  });
  const nextBoot = "t01-boot-b";
  await f.t.mutation(api.executionBindings.registerExecutionDaemonBoot, {
    owner_device_id: machine,
    daemon_boot_id: nextBoot,
    api_token: f.bearer,
    owned_agents: ["codex"],
  });
  const claimed = await claimStart(f, 1, "operation", nextBoot);
  const state = await f.t.run(async ({ db }) => ({
    binding: await db.get(f.binding),
    message: await db.get(f.message),
    projection: await db
      .query("run_turn_projections")
      .withIndex("by_conversation_run", (q) =>
        q.eq("conversation_id", f.conversation).eq("run", 1),
      )
      .unique(),
  }));
  return { claimed, state, nextBoot };
}

test("T01 observed: a ready binding claimed by a new boot moves to that boot, clears the open turn, and requeues a claimed delivery", async () => {
  const { claimed, state, nextBoot } = await bootTransferSession(false);
  expect(claimed).toMatchObject({
    state: "ready",
    binding: { daemonBootId: nextBoot },
  });
  expect(state.binding?.daemon_boot_id).toBe(nextBoot);
  expect(state.projection?.open_turn).toBeNull();
  expect(state.message?.delivery_status).toBe("pending");
});

test("T01 observed: a ready binding claimed by a new boot marks a delivery-started message ambiguous", async () => {
  const { claimed, state, nextBoot } = await bootTransferSession(true);
  expect(claimed).toMatchObject({ state: "ready" });
  expect(state.binding?.daemon_boot_id).toBe(nextBoot);
  expect(state.projection?.open_turn).toBeNull();
  expect(state.message?.delivery_status).toBe("ambiguous");
});

test("T06 observed: a non-retryable start failure blocks every later start and restart keeps the same epoch", async () => {
  const f = await startingSession("t06-op");
  await f.t.mutation(
    api.executionBindings.publishStartFailedBeforeEffect,
    startOutcome(f, "t06-op"),
  );
  expect((await f.t.run(({ db }) => db.get(f.binding)))?.state).toBe(
    "start-failed-before-effect",
  );
  expect(await claimStart(f, 1, "t06-op-retry")).toMatchObject({
    state: "busy",
    failure: { code: "START_NOT_RETRYABLE" },
  });

  await restart(f);
  const after = await epochState(f);
  const conv = await f.t.run(({ db }) => db.get(f.conversation));
  expect(conv?.status).toBe("active");
  expect(after.head?.current_epoch).toBe(1);
  expect(after.bindings).toHaveLength(1);
  expect(await claimStart(f, 1, "t06-op-after-restart")).toMatchObject({
    state: "busy",
    failure: { code: "START_NOT_RETRYABLE" },
  });
});

test("T07 observed: an ambiguous start blocks every later start and restart, repair, and a human send keep the same epoch", async () => {
  const f = await startingSession("t07-op");
  await f.t.mutation(
    api.executionBindings.publishStartAmbiguous,
    startOutcome(f, "t07-op"),
  );
  expect((await f.t.run(({ db }) => db.get(f.binding)))?.state).toBe(
    "start-ambiguous",
  );
  expect(await claimStart(f, 1, "t07-op-retry")).toMatchObject({
    state: "busy",
    failure: { code: "START_AMBIGUOUS" },
  });

  await restart(f);
  await asUser(f.t, f.owner).mutation(api.sessionRestart.repairSession, {
    conversation_id: f.conversation,
  });
  await asUser(f.t, f.owner).mutation(
    api.pendingMessages.sendMessageToSession,
    {
      conversation_id: f.conversation,
      content: "are you there",
      client_id: "t07-human-send",
      human: true,
    },
  );
  const after = await epochState(f);
  expect(after.head?.current_epoch).toBe(1);
  expect(after.bindings).toHaveLength(1);
  expect(after.bindings[0]?.state).toBe("start-ambiguous");
});

test("T07 observed: a quarantined binding refuses a start claim as not retryable", async () => {
  const f = await startingSession("t07-quarantine-op");
  await f.t.run(({ db }) => db.patch(f.binding, { state: "quarantined" }));
  expect(await claimStart(f, 1, "t07-quarantine-retry")).toMatchObject({
    state: "busy",
    failure: { code: "START_NOT_RETRYABLE" },
  });
});

test("T08 observed: a send after a startup kill lands on the stopped epoch and waits for a successor", async () => {
  const f = await startingSession("op-start-1");
  await kill(f);
  expect(await publishReady(f, 1, "op-start-1")).toEqual({
    accepted: false,
    reason: "conversation-stopped",
  });
  let head = await f.t.run(({ db }) => db.get(f.head));
  expect(head?.current_epoch).toBe(2);
  expect(head?.admission_epoch).toBe(1);

  await restart(f);
  await asUser(f.t, f.owner).mutation(
    api.pendingMessages.sendMessageToSession,
    {
      conversation_id: f.conversation,
      content: "after the startup kill",
      client_id: "t08-human-send",
      human: true,
    },
  );
  const sent = await f.t.run(async ({ db }) =>
    (
      await db
        .query("pending_messages")
        .withIndex("by_conversation_id", (q) =>
          q.eq("conversation_id", f.conversation),
        )
        .collect()
    ).find((row) => row.client_id === "t08-human-send"),
  );
  expect(sent?.execution_epoch).toBe(1);

  expect(await claimStart(f, 2, "op-start-2")).toMatchObject({
    state: "claimed",
  });
  expect(await publishReady(f, 2, "op-start-2")).toMatchObject({
    accepted: true,
  });
  head = await f.t.run(({ db }) => db.get(f.head));
  const lease = await f.claim("t08-epoch-2");
  if (lease.status !== "granted") throw new Error("Expected a grant");
  const claimed = await f.t.run((ctx) =>
    claimNextDeliveryInDb(ctx, f.owner, {
      conversationId: f.conversation,
      executionEpoch: 2,
      configurationRevision: 1,
      ownerDeviceId: machine,
      daemonBootId: boot,
      runtimeId: "thr_epoch_2",
      fencingToken: lease.fencing_token,
      now: Date.now(),
    }),
  );
  expect({ admission: head?.admission_epoch, claimed }).toMatchObject({
    admission: 1,
    claimed: { state: "waiting-for-successor" },
  });
});

test("T09 observed: two restarts with the same request_id both bump restart_generation", async () => {
  const f = await setupOwnedSession();
  await restart(f, "t09-request");
  await restart(f, "t09-request");
  const head = await f.t.run(({ db }) => db.get(f.head));
  expect(head?.restart_generation).toBe(2);
});

test("T10 observed: markSessionActive on a killed then restored owned session brings it back into work", async () => {
  const f = await setupOwnedSession();
  await kill(f, true);
  await asUser(f.t, f.owner).mutation(
    api.cliSessionActions.cliSetSessionVisibility,
    { session: String(f.conversation), action: "undismiss" },
  );
  const restored = await f.t.run(({ db }) => db.get(f.conversation));
  expect(restored?.status).toBe("completed");
  expect(await listWork(f)).toEqual([]);

  await f.t.mutation(api.conversationStatus.markSessionActive, {
    conversation_id: String(f.conversation),
    api_token: f.bearer,
  });
  const active = await f.t.run(({ db }) => db.get(f.conversation));
  expect(active?.status).toBe("active");
  expect(await listWork(f)).toHaveLength(1);
});

test("T10 observed: markSessionCompleted on an idle ready owned session completes it and drops it from work", async () => {
  const f = await setupOwnedSession();
  await f.t.run(async ({ db }) => {
    await db.delete(f.message);
    await db.patch(f.conversation, {
      status: "active",
      has_pending_messages: false,
    });
    await syncSessionStart(db, f.conversation);
  });
  expect(await listWork(f)).toHaveLength(1);
  await f.t.mutation(api.conversationStatus.markSessionCompleted, {
    conversation_id: String(f.conversation),
    api_token: f.bearer,
  });
  const conv = await f.t.run(({ db }) => db.get(f.conversation));
  expect(conv?.status).toBe("completed");
  expect(await listWork(f)).toEqual([]);
});

describe("device move traces", () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: start });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  type MoveFixture = Awaited<ReturnType<typeof moveDriverFixture>>;
  const moveAuth = {
    protocol_version: 1,
    capabilities: [...EXECUTION_PROTOCOL_CAPABILITIES],
  };
  const sourceWork = (f: MoveFixture) =>
    f.t.query(api.executionBindings.listExecutionWork, {
      ...moveAuth,
      api_token: f.bearer,
      owner_device_id: machine,
      daemon_boot_id: boot,
    });
  const destinationWork = (f: MoveFixture) =>
    f.t.query(api.executionBindings.listExecutionWork, {
      ...moveAuth,
      api_token: f.targetToken,
      owner_device_id: device,
      daemon_boot_id: targetBoot,
    });
  const stopSource = async (
    f: MoveFixture,
    moveId: string,
    fencingToken: string,
  ) => {
    const response = await f.t.fetch("/edge/v1/move.source-stopped", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${f.bearer}`,
      },
      body: JSON.stringify({
        v: 1,
        session: f.conversation,
        run: 1,
        fencing_token: fencingToken,
        move_id: moveId,
        boot,
        runtime: "runtime",
      }),
    });
    return { status: response.status, body: await response.json() };
  };
  const recordedMove = async () => {
    const f = await moveDriverFixture();
    const lease = await f.claim("t18-source");
    if (lease.status !== "granted") throw new Error("Expected a lease");
    const moveId = await f.t.mutation(internal.edgeRunLease.recordMove, {
      ...f.target,
      destination_runner_id: f.runner,
    });
    return { f, lease, moveId };
  };
  const confirmStop = (f: MoveFixture, moveId: string, fencingToken: string) =>
    f.t.mutation(internal.edgeRunLease.confirmMoveSourceStop, {
      bearer: f.bearer,
      conversation_id: f.conversation,
      move_id: moveId,
      run: 1,
      daemon_boot_id: boot,
      runtime_id: "runtime",
      fencing_token: fencingToken,
    });
  const release = (f: MoveFixture, fencingToken: string) =>
    f.t.mutation(internal.edgeRunLease.release, f.requestFence(fencingToken));

  test("T18 observed: a kill during a preparing move leaves both devices without work", async () => {
    const { f, lease, moveId } = await recordedMove();
    expect(await stopSource(f, moveId, lease.fencing_token)).toMatchObject({
      body: { status: "recorded" },
    });
    await f.pulse();
    await finishMoveFiles(f.t);
    await f.pulse(MOVE_FILES_POLL_MS);
    await f.pulse(MOVE_FILES_POLL_MS);
    expect((await f.readHead())?.device_move?.phase).toBe("preparing");
    expect(await destinationWork(f)).toHaveLength(1);

    await asUser(f.t, f.owner).mutation(api.sessionRestart.killSession, {
      conversation_id: f.conversation,
      mark_completed: true,
    });
    expect((await f.readHead())?.device_move?.phase).toBe("preparing");
    expect(await sourceWork(f)).toEqual([]);
    expect(await destinationWork(f)).toEqual([]);
  });

  test("T18 observed: after a kill on a recorded move a released source lease stop answers stale", async () => {
    const { f, lease, moveId } = await recordedMove();
    await asUser(f.t, f.owner).mutation(api.sessionRestart.killSession, {
      conversation_id: f.conversation,
      mark_completed: true,
    });
    expect(await sourceWork(f)).toEqual([]);
    expect(await destinationWork(f)).toEqual([]);
    expect(await release(f, lease.fencing_token)).toMatchObject({
      status: "released",
    });
    expect(await stopSource(f, moveId, lease.fencing_token)).toEqual({
      status: 200,
      body: { v: 1, status: "stale" },
    });
    await expect(confirmStop(f, moveId, lease.fencing_token)).rejects.toThrow(
      "A released or expired lease cannot prove a source stop",
    );
  });

  test("T18 observed: a released source lease stop answers stale on the edge route and the direct confirm refuses it", async () => {
    const { f, lease, moveId } = await recordedMove();
    expect(await release(f, lease.fencing_token)).toMatchObject({
      status: "released",
    });
    expect(await stopSource(f, moveId, lease.fencing_token)).toEqual({
      status: 200,
      body: { v: 1, status: "stale" },
    });
    await expect(confirmStop(f, moveId, lease.fencing_token)).rejects.toThrow(
      "A released or expired lease cannot prove a source stop",
    );
  });
});

test("T20 observed: disposing a starting binding with proven-no-effect stops it while the card still runs and restart keeps the epoch", async () => {
  const f = await startingSession("t20-op");
  await f.t.mutation(api.executionBindings.disposePreReadyBinding, {
    conversation_id: f.conversation,
    epoch: 1,
    expected_state: "starting",
    configuration_revision: 1,
    owner_device_id: machine,
    daemon_boot_id: boot,
    operation_id: "t20-op",
    inspection: "proven-no-effect",
    evidence: "no process was started",
    api_token: f.bearer,
  });
  const state = await f.t.run(async ({ db }) => ({
    binding: await db.get(f.binding),
    card: await sessionStartOf(db, f.conversation),
  }));
  expect(state.binding?.state).toBe("stopped");
  expect(state.card?.execution_stopped).toBe(false);
  expect(await claimStart(f, 1, "t20-op-retry")).toMatchObject({
    state: "busy",
    failure: { code: "START_NOT_RETRYABLE" },
  });
  await restart(f);
  const after = await epochState(f);
  expect(after.head?.current_epoch).toBe(1);
  expect(after.bindings).toHaveLength(1);
});

test("T21 observed: starting a claimed delivery after a kill is refused because the kill cancelled the claim, and the conversation stays killed", async () => {
  const f = await setupOwnedSession();
  const grant = await f.claim("t21-claim");
  if (grant.status !== "granted") throw new Error("Expected a grant");
  const delivered = await f.deliver(grant.fencing_token);
  if (delivered.state !== "claimed") throw new Error("Expected a claim");
  const { permit } = delivered;
  await kill(f);
  const killed = await f.t.run(({ db }) => db.get(f.conversation));
  expect(killed?.inbox_killed_at).toBeGreaterThan(0);

  await expect(
    f.t.run((ctx) =>
      startDeliveryInDb(ctx, f.owner, {
        ...permit,
        conversationId: f.conversation,
        conversationSequence: Number(permit.conversationSequence),
        fencingToken: grant.fencing_token,
        now: Date.now(),
      }),
    ),
  ).rejects.toThrow("DELIVERY_PERMIT_FENCE_MISMATCH");
  const state = await f.t.run(async ({ db }) => ({
    conv: await db.get(f.conversation),
    message: await db.get(f.message),
  }));
  expect(state.conv?.inbox_killed_at).toBe(killed?.inbox_killed_at);
  expect(state.message).toMatchObject({
    status: "cancelled",
    delivery_status: "cancelled-by-supersession",
  });
});

async function claimedDelivery(f: Fixture, claimId: string) {
  const grant = await f.claim(claimId);
  if (grant.status !== "granted") throw new Error("Expected a grant");
  const delivered = await f.deliver(grant.fencing_token);
  if (delivered.state !== "claimed") throw new Error("Expected a claim");
  return {
    ...delivered.permit,
    conversationId: f.conversation,
    conversationSequence: Number(delivered.permit.conversationSequence),
    fencingToken: grant.fencing_token,
    now: Date.now(),
  };
}

function lifecycle(f: Fixture) {
  return f.t.run(async ({ db }) => ({
    conv: await db.get(f.conversation),
    card: await sessionStartOf(db, f.conversation),
    message: await db.get(f.message),
  }));
}

test("T21 observed: on a killed persistent anchor the claimed attempt survives and starting it clears inbox_killed_at while the session_starts card stays stopped", async () => {
  const f = await setupOwnedSession();
  await f.t.run(async ({ db }) => {
    await db.patch(f.conversation, { persistent: true });
    await syncSessionStart(db, f.conversation);
  });
  const permit = await claimedDelivery(f, "t21-anchor");
  await kill(f, false);
  const killed = await lifecycle(f);
  expect(killed.conv?.inbox_killed_at).toBeGreaterThan(0);
  expect(killed.card?.execution_stopped).toBe(true);
  expect(killed.message?.delivery_status).toBe("claimed");

  await f.t.run((ctx) => startDeliveryInDb(ctx, f.owner, permit));
  const after = await lifecycle(f);
  expect(after.message?.delivery_status).toBe("delivery-started");
  expect(after.conv?.inbox_killed_at).toBeUndefined();
  expect(after.card?.execution_stopped).toBe(true);
});

test("T21 observed: a close with a claimed attempt is set aside as a stash because the claimed message is still a pending row", async () => {
  const f = await setupOwnedSession();
  await f.t.run(async ({ db }) => {
    await db.patch(f.conversation, {
      session_id: "sess-t21-close",
      message_count: 1,
      has_pending_messages: false,
    });
    await db.insert("messages", {
      conversation_id: f.conversation,
      role: "user",
      content: "hello",
      message_uuid: "msg-t21-close",
      timestamp: Date.now(),
    });
  });
  const permit = await claimedDelivery(f, "t21-close");
  await asUser(f.t, f.owner).mutation(api.dispatch.dispatch, {
    action: "closeSession",
    args: [f.conversation],
    patches: {
      conversations: { [f.conversation]: { inbox_dismissed_at: Date.now() } },
    },
  });
  const closed = await lifecycle(f);
  expect(closed.message).toMatchObject({
    status: "pending",
    delivery_status: "claimed",
  });
  expect(closed.conv?.inbox_dismissed_at).toBeUndefined();
  expect(closed.conv?.inbox_stashed_at).toBeGreaterThan(0);
  expect(closed.card?.execution_stopped).toBe(false);

  await f.t.run((ctx) => startDeliveryInDb(ctx, f.owner, permit));
  const after = await lifecycle(f);
  expect(after.message?.delivery_status).toBe("delivery-started");
  expect(after.conv?.inbox_stashed_at).toBe(closed.conv?.inbox_stashed_at);
});

test("T20 observed: disposing a requested binding with no operation as proven-no-effect stops it while the card still runs", async () => {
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
  await f.t.mutation(api.executionBindings.disposePreReadyBinding, {
    conversation_id: f.conversation,
    epoch: 1,
    expected_state: "requested",
    configuration_revision: 1,
    owner_device_id: machine,
    daemon_boot_id: boot,
    inspection: "proven-no-effect",
    evidence: "no start was ever claimed",
    api_token: f.bearer,
  });
  const state = await lifecycle(f);
  const binding = await f.t.run(({ db }) => db.get(f.binding));
  expect(binding?.state).toBe("stopped");
  expect(state.card?.execution_stopped).toBe(false);
  expect(await claimStart(f, 1, "t20-requested-retry")).toMatchObject({
    state: "busy",
    failure: { code: "START_NOT_RETRYABLE" },
  });
});
