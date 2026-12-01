import { cardPromptDigest } from "../test-helpers/approval-card-digest.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";

import { registerFixtureBoot } from "../test-helpers/execution-boot.testkit";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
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
import {
  abandonAmbiguousAndResendInDb,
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
      capabilities: [
        ...requireFixture(binding.capabilities, "binding capabilities"),
        TAKEOVER_FENCE_CAPABILITY,
      ],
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

test("T45: a kill with the lease held disables takeover", async () => {
  const f = await takeoverFixture();
  const before = await asUser(f.t, f.other).query(api.collab.steerClaimState, {
    conversation_id: f.conversation,
  });
  expect(requireFixture(before, "steer claim state").can_take_over).toBe(true);
  await kill(f);
  const after = await asUser(f.t, f.other).query(api.collab.steerClaimState, {
    conversation_id: f.conversation,
  });
  expect(after).toMatchObject({
    can_take_over: false,
    takeover_pending: false,
  });
  expect(
    await asUser(f.t, f.other).mutation(api.collab.takeOverSteer, {
      conversation_id: f.conversation,
      expected: observed,
      expected_holder: f.owner,
      expected_token: before!.baton_token,
    }),
  ).toMatchObject({ status: "refused" });
});

test("T47: a steer with a previously valid turn is stale after a kill", async () => {
  const f = await steerDeliveryFixture();
  await kill(f);
  expect(await stopMarkers(f)).toMatchObject({ killed: true, stopped: true });
  await expect(f.send("t47-steer", observed)).rejects.toThrow("STALE_TURN");
  const rows = await f.rows();
  const sent = rows.messages.find((row) => row.client_id === "t47-steer");
  expect(sent).toBeUndefined();
  expect(await stopMarkers(f)).toMatchObject({
    killed: true,
    stopped: true,
  });
});

test("T48: a web close after an owned kill records the close without queueing a kill command", async () => {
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
  expect(state.kills).toHaveLength(0);
  expect(state.conv).toMatchObject({
    inbox_closed_at: closedAt,
    inbox_dismissed_at: closedAt,
    status: "active",
  });
  expect(state.conv?.inbox_killed_at).toBeGreaterThan(0);
});

test("T51: a stopped owned session refuses a risk resend", async () => {
  const { f, permit } = await ambiguousAfterKill();
  expect(await stopMarkers(f)).toMatchObject({ killed: true, stopped: true });
  await expect(
    f.t.run((ctx) =>
      abandonAmbiguousAndResendInDb(ctx, f.owner, {
        ...permit,
        newClientId: "t51-resend",
        resolutionEvidence: "the operator accepted the risk",
      }),
    ),
  ).rejects.toThrow("EXECUTION_CONVERSATION_STOPPED");
  expect(await stopMarkers(f)).toEqual({
    killed: true,
    dismissed: false,
    stopped: true,
    status: "completed",
  });
});

test("T53: a live owned turn receives stop-and-send without a managed session", async () => {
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
  expect(
    await f.t.run(({ db }) => db.query("managed_sessions").collect()),
  ).toEqual([]);
  const result = await asUser(f.t, f.owner).mutation(
    api.sessionRestart.stopAndSendToSession,
    {
      conversation_id: f.conversation,
      content: "stop and send",
      client_id: "t53-stop-send",
      pressed_at: start,
    },
  );
  expect(result).toEqual({ interrupted: true });
  const escapes = await f.t.run(async ({ db }) =>
    (await db.query("daemon_commands").collect()).filter(
      (cmd) => cmd.command === "escape",
    ),
  );
  expect(escapes).toHaveLength(1);
  expect(JSON.parse(escapes[0]!.args!)).toMatchObject({
    run: 1,
    turn: "turn-live",
    fencing_token: grant.fencing_token,
  });
});

test("T43: a killed owned session refuses an approval answer while its lease is held", async () => {
  const f = await ownedPrompt();
  await kill(f);
  const lease = await f.t.run(({ db }) => db.get(f.address.lease_id));
  expect(lease?.released_at).toBeUndefined();
  expect(lease?.expires_at).toBeGreaterThan(Date.now());
  expect(
    await f.browser.mutation(api.approvalDecisions.answer, {
      card_id: f.cardId,
      prompt_digest: await cardPromptDigest(f.t, f.cardId),
      answer: { type: "deny" },
      remember: false,
    }),
  ).toMatchObject({ status: "refused" });
  expect(await f.rows()).toEqual([]);
});

test.each(["stopped", "deleted", "moving"] as const)(
  "finishing an in-flight prompt answer for a %s conversation settles the row",
  async (state) => {
    const f = await ownedPrompt();
    const id = await f.answer();
    expect(await f.next()).toMatchObject({ status: "command", command_id: id });
    await f.t.run(async ({ db }) => {
      if (state === "stopped")
        await db.patch(f.conversation, { execution_stopped: true });
      if (state === "deleted") await db.delete(f.conversation);
      if (state === "moving")
        await db.patch(f.head, {
          device_move: {
            source_epoch: 1,
            destination_device_id: "destination",
            destination_runner_id: f.owner,
            next_epoch: 2,
            settlement_deadline: start + 5_000,
          },
        });
    });
    const report = (bearer: string) =>
      f
        .post(
          "commands.result",
          {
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
          },
          bearer,
        )
        .then((response) => response.json());
    for (const bearer of [f.wrongDevice, f.wrongUser]) {
      expect(await report(bearer)).toEqual({ v: 1, status: "stale" });
      expect((await f.rows())[0]?.finished_at).toBeUndefined();
    }
    expect(await report(f.bearer)).toEqual({ v: 1, status: "stale" });
    expect((await f.rows())[0]?.finished_at).toBe(start);
  },
);

test("T50: making a shared session private finishes the former driver's pending answer", async () => {
  const f = await ownedPrompt();
  const id = await f.answer();
  const driver = await f.t.run(async ({ db }) => {
    const rows = fixtureRows(db, "owned visibility trace");
    const driver = await rows.user();
    const team = await rows.team();
    await rows.membership(f.owner, team);
    await rows.membership(driver, team);
    await db.patch(f.conversation, {
      team_id: team,
      is_private: false,
      team_visibility: "full",
    });
    await db.insert("session_participants", {
      conversation_id: f.conversation,
      user_id: driver,
      rung: "drive",
      granted_by: f.owner,
      revision: 1,
      updated_at: start,
    });
    await db.patch(id, { actor_user_id: driver });
    return driver;
  });
  expect((await f.rows())[0]).toMatchObject({ _id: id, actor_user_id: driver });
  expect(await f.next()).toMatchObject({ status: "command", command_id: id });
  await f.browser.mutation(api.conversationPrivacy.setPrivacy, {
    conversation_id: f.conversation,
    is_private: true,
  });
  expect((await f.rows())[0]?.finished_at).toBe(start);
  expect(await f.next()).toMatchObject({ status: "empty" });
});
