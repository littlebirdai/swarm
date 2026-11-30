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
import { clearEventTurn } from "./lib/edge/runEvents";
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

test("T43 observed: after a kill with the lease held the prompt pump hands out the answer and the result is recorded", async () => {
  const f = await ownedPrompt();
  const id = await f.answer();
  await kill(f);
  const first = await f.next();
  const result = await f.post("commands.result", {
    v: 1,
    machine,
    boot,
    command_id: id,
    claim: {
      session: f.conversation,
      run: 1,
      fencing_token: f.lease.fencing_token,
    },
    outcome: "completed",
    output: null,
  });
  const rows = await f.rows();
  expect({
    first,
    result: await result.json(),
    finished: rows[0]?.finished_at,
  }).toEqual({
    first: expect.objectContaining({ status: "command", command_id: id }),
    result: { v: 1, status: "stale" },
    finished: undefined,
  });
  expect(await f.next()).toMatchObject({ status: "command", command_id: id });
});

test("T44 observed: after a kill with the lease held the prompt stays answerable and an answer is accepted", async () => {
  const f = await edgePromptFixture("permission");
  await makeOwned(f);
  const listed = async () =>
    (
      await f.browser.query(api.permissions.listAnswerablePromptAddresses, {
        conversation_id: f.conversation,
      })
    ).map((prompt) => prompt.prompt_id);
  expect(await listed()).toEqual([f.target.prompt_id]);
  await kill(f);
  expect(await listed()).toEqual([f.target.prompt_id]);
  const id = await f.answer();
  expect(await f.rows()).toMatchObject([{ _id: id }]);
});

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

test("T45 observed: right after a kill with the lease held the steer claim state still offers a takeover", async () => {
  const f = await takeoverFixture();
  await kill(f);
  expect(
    await asUser(f.t, f.other).query(api.collab.steerClaimState, {
      conversation_id: f.conversation,
    }),
  ).toMatchObject({
    holder: { id: f.owner },
    can_take_over: true,
    takeover_pending: false,
  });
});

test("T46 observed: a turn end after a recorded takeover leaves claims.takeover set and clearing an empty turn does nothing", async () => {
  const f = await takeoverFixture();
  const taken = await asUser(f.t, f.other).mutation(api.collab.takeOverSteer, {
    conversation_id: f.conversation,
    expected: observed,
    expected_holder: f.owner,
    expected_token: null,
  });
  expect(taken.status).toBe("granted");
  const fence = await f.next();
  if (fence.status !== "takeover_fence")
    throw new Error("Expected takeover fence");
  const ack = await f.t.fetch("/edge/v1/takeover.ack", {
    method: "POST",
    headers: { authorization: `Bearer ${f.bearer}` },
    body: JSON.stringify({
      ...f.fence,
      fence_id: fence.fence_id,
      turn: fence.turn,
      baton_token: fence.baton_token,
    }),
  });
  expect(await ack.json()).toMatchObject({ status: "recorded" });

  const appended = await f.t.mutation(internal.edgeRunLease.append, {
    ...f.requestFence(f.fence.fencing_token),
    events_json: JSON.stringify([
      {
        v: 1,
        session: f.conversation,
        run: 1,
        source: "provider",
        turn: observed.id,
        at: start,
        seq: 1,
        kind: "turn.ended",
        body: { reason: "completed" },
      },
    ]),
  });
  expect(appended).toMatchObject({ status: "appended" });
  const claim = await f.t.run(async ({ db }) =>
    (await db.query("claims").collect()).find(
      (row) => row.conversation_id === f.conversation,
    ),
  );
  expect(claim?.takeover).toBeDefined();

  const projection = await f.t.run(async (ctx) => {
    await ctx.db.patch(f.projection, {
      turn_ids: [],
      open_turn: { id: "left-open", prompt_ids: [] },
    });
    const binding = (await ctx.db.get(f.binding))!;
    await clearEventTurn(ctx, binding, start + 1);
    return ctx.db.get(f.projection);
  });
  expect(projection?.open_turn).toMatchObject({ id: "left-open" });
});

test("T47 observed: a steer send with an observed turn after a kill is admitted and revives the conversation", async () => {
  const f = await steerDeliveryFixture();
  await kill(f);
  expect(await stopMarkers(f)).toMatchObject({ killed: true, stopped: true });
  await f.send("t47-steer", observed);
  const rows = await f.rows();
  const sent = rows.messages.find((row) => row.client_id === "t47-steer");
  expect(sent).toMatchObject({ status: "pending", delivery_status: "pending" });
  expect(await stopMarkers(f)).toMatchObject({
    killed: false,
    stopped: false,
  });
});

test("T48 observed: a web close after a kill without mark_completed sets inbox_closed_at but the queued kill_session is not duplicated", async () => {
  const f = await setupOwnedSession();
  await kill(f, false);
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
  expect(state.kills).toHaveLength(1);
  expect(state.conv).toMatchObject({
    inbox_closed_at: closedAt,
    inbox_dismissed_at: closedAt,
    status: "active",
  });
  expect(state.conv?.inbox_killed_at).toBeGreaterThan(0);
});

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

test("T51 observed: a risk resend of an ambiguous delivery after a kill clears inbox_killed_at and completed status but leaves the session_starts card stopped", async () => {
  const { f, permit } = await ambiguousAfterKill();
  expect(await stopMarkers(f)).toMatchObject({ killed: true, stopped: true });
  const resent = await f.t.run((ctx) =>
    abandonAmbiguousAndResendInDb(ctx, f.owner, {
      ...permit,
      newClientId: "t51-resend",
      resolutionEvidence: "the operator accepted the risk",
    }),
  );
  expect(resent).toMatchObject({ originalDeliveryId: permit.deliveryId });
  expect(await stopMarkers(f)).toEqual({
    killed: false,
    dismissed: false,
    stopped: true,
    status: "active",
  });
});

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

test("T53 observed: stop-and-send on a live owned session with an open turn and no managed session inserts no escape", async () => {
  const f = await setupOwnedSession();
  const grant = await f.claim("t53-claim");
  if (grant.status !== "granted") throw new Error("Expected a grant");
  await f.t.run(async ({ db }) => {
    const projection = await db
      .query("run_turn_projections")
      .withIndex("by_conversation_run", (q) =>
        q.eq("conversation_id", f.conversation).eq("run", 1),
      )
      .unique();
    if (!projection) throw new Error("Expected a turn projection");
    await db.patch(projection._id, {
      turn_ids: ["turn-live"],
      open_turn: { id: "turn-live", prompt_ids: [] },
    });
  });
  const result = await asUser(f.t, f.owner).mutation(
    api.sessionRestart.stopAndSendToSession,
    {
      conversation_id: f.conversation,
      content: "stop and send",
      client_id: "t53-stop-send",
      pressed_at: start,
    },
  );
  expect(result).toEqual({ interrupted: false });
  const escapes = await f.t.run(async ({ db }) =>
    (await db.query("daemon_commands").collect()).filter(
      (cmd) => cmd.command === "escape",
    ),
  );
  expect(escapes).toEqual([]);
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

test("T48 observed: once the first kill_session has run, a web close after a kill inserts a second kill_session", async () => {
  const f = await setupOwnedSession();
  await kill(f, false);
  await f.t.run(async ({ db }) => {
    for (const cmd of await db.query("daemon_commands").collect())
      if (cmd.command === "kill_session")
        await db.patch(cmd._id, { executed_at: Date.now() });
  });
  await asUser(f.t, f.owner).mutation(api.dispatch.dispatch, {
    action: "closeSession",
    args: [f.conversation],
    patches: {
      conversations: { [f.conversation]: { inbox_dismissed_at: Date.now() } },
    },
  });
  const kills = await f.t.run(async ({ db }) =>
    (await db.query("daemon_commands").collect()).filter(
      (cmd) => cmd.command === "kill_session",
    ),
  );
  expect(kills).toHaveLength(2);
  expect(JSON.parse(kills[1]!.args)).toMatchObject({ keep_workspace: true });
});
