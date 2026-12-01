import { registerFixtureBoot } from "../test-helpers/execution-boot.testkit";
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
import type { Id } from "./_generated/dataModel";
import {
  claimNextDeliveryInDb,
  EXECUTION_PROTOCOL_CAPABILITIES,
} from "./executionBindings";
import { sessionStartOf, syncSessionStart } from "./lib/sessionStarts";

const ownedHandle =
  OWNED_RUNTIMES.codex.checkpointPrefix +
  JSON.stringify({
    threadId: "thr_owned_stop_traces",
    sandbox: "read-only",
    approvalPolicy: "on-request",
  });

type Fixture = Awaited<ReturnType<typeof setupRunLease>>;

async function setupOwnedSession() {
  const f = await setupRunLease();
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
  return f;
}

function listWork(f: Fixture) {
  return f.t
    .query(api.executionBindings.listExecutionWork, {
      owner_device_id: machine,
      daemon_boot_id: boot,
      protocol_version: 1,
      capabilities: [...EXECUTION_PROTOCOL_CAPABILITIES],
      api_token: f.bearer,
    })
    .then(({ work }) => work);
}

function kill(f: Fixture, markCompleted = true) {
  return asUser(f.t, f.owner).mutation(api.sessionRestart.killSession, {
    conversation_id: f.conversation,
    mark_completed: markCompleted,
  });
}

async function leasedDelivery(f: Fixture, claimId: string, begin = true) {
  const grant = await f.claim(claimId);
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
  if (begin) await f.t.mutation(internal.edgeDelivery.start, delivery);
  return { grant, leaseFence, delivery };
}

function messages(f: Fixture) {
  return f.t.run(({ db }) =>
    db
      .query("pending_messages")
      .withIndex("by_conversation_id", (q) =>
        q.eq("conversation_id", f.conversation),
      )
      .collect(),
  );
}

function commands(f: Fixture, name: string) {
  return f.t.run(async ({ db }) =>
    (await db.query("daemon_commands").collect()).filter(
      (cmd) => cmd.command === name,
    ),
  );
}

test("T02 observed: a replayed pre-kill proven-no-effect settle is duplicate while the lease is held and stale after release", async () => {
  const f = await setupOwnedSession();
  const { grant, delivery } = await leasedDelivery(f, "t02-claim");
  await kill(f);

  const settleArgs = {
    ...delivery,
    outcome: "failed" as const,
    retryable: true,
    resolution_evidence: "proven-no-effect-after-kill",
  };
  expect(await f.t.mutation(internal.edgeDelivery.settle, settleArgs)).toEqual({
    v: 1,
    status: "recorded",
  });
  expect(await f.t.mutation(internal.edgeDelivery.settle, settleArgs)).toEqual({
    v: 1,
    status: "duplicate",
  });

  expect(
    await f.t.mutation(
      internal.edgeRunLease.release,
      f.requestFence(grant.fencing_token),
    ),
  ).toMatchObject({ status: "released" });
  expect(await f.t.mutation(internal.edgeDelivery.settle, settleArgs)).toEqual({
    v: 1,
    status: "stale",
  });
});

test("T03 observed: Escape on a parked or killed owned session stamps a null fencing token", async () => {
  const f = await setupOwnedSession();
  const grant = await f.claim("t03-parked");
  if (grant.status !== "granted") throw new Error("Expected a grant");
  expect(
    await f.t.mutation(
      internal.edgeRunLease.release,
      f.requestFence(grant.fencing_token),
    ),
  ).toMatchObject({ status: "released" });

  await asUser(f.t, f.owner).mutation(api.sessionRestart.sendEscapeToSession, {
    conversation_id: f.conversation,
    pressed_at: start,
  });
  let escapes = await commands(f, "escape");
  expect(escapes).toHaveLength(1);
  expect(
    JSON.parse(requireFixture(escapes[0]?.args, "escape command arguments")),
  ).toMatchObject({
    conversation_id: f.conversation,
    run: 1,
    fencing_token: null,
    turn: null,
  });

  const k = await setupOwnedSession();
  const killedGrant = await k.claim("t03-killed");
  if (killedGrant.status !== "granted") throw new Error("Expected a grant");
  await kill(k);
  await asUser(k.t, k.owner).mutation(api.sessionRestart.sendEscapeToSession, {
    conversation_id: k.conversation,
    pressed_at: start,
  });
  escapes = await commands(k, "escape");
  expect(escapes).toHaveLength(1);
  expect(
    JSON.parse(requireFixture(escapes[0]?.args, "escape command arguments")),
  ).toMatchObject({
    conversation_id: k.conversation,
    run: 1,
    fencing_token: null,
    turn: null,
  });
});

test("T04 observed: a second kill keeps inbox_killed_at, keeps the same kill generation and queues no legacy command", async () => {
  const f = await setupOwnedSession();
  await kill(f);
  const first = await f.t.run(({ db }) => db.get(f.conversation));
  expect(first?.inbox_killed_at).toBeGreaterThan(0);
  expect(first?.pending_kill_generation).toBe(1);

  await new Promise((resolve) => setTimeout(resolve, 5));
  await kill(f);
  const second = await f.t.run(({ db }) => db.get(f.conversation));
  expect(second?.inbox_killed_at).toBe(first?.inbox_killed_at);
  expect(second?.pending_kill_generation).toBe(1);
  expect(await commands(f, "kill_session")).toHaveLength(0);
});

async function removeQueuedRows(f: Fixture, keep: Id<"pending_messages">) {
  await f.t.run(async ({ db }) => {
    for (const row of await db
      .query("pending_messages")
      .withIndex("by_conversation_id", (q) =>
        q.eq("conversation_id", f.conversation),
      )
      .collect()) {
      if (row._id !== keep) await db.delete(row._id);
    }
  });
}

test("T05 observed: a close with a started delivery is set aside as a stash and the late retryable settle requeues the message to pending", async () => {
  const f = await setupOwnedSession();
  await f.t.run(async ({ db }) => {
    await db.patch(f.conversation, {
      session_id: "sess-t05-close",
      message_count: 1,
    });
    await db.insert("messages", {
      conversation_id: f.conversation,
      role: "user",
      content: "hello",
      message_uuid: "msg-t05-1",
      timestamp: Date.now(),
    });
  });
  const { delivery } = await leasedDelivery(f, "t05-close-claim");
  await removeQueuedRows(f, f.message);

  await asUser(f.t, f.owner).mutation(api.dispatch.dispatch, {
    action: "closeSession",
    args: [f.conversation],
    patches: {
      conversations: { [f.conversation]: { inbox_dismissed_at: Date.now() } },
    },
  });
  const closed = await f.t.run(({ db }) => db.get(f.conversation));
  const settled = await f.t.mutation(internal.edgeDelivery.settle, {
    ...delivery,
    outcome: "failed",
    retryable: true,
    detail: "closed mid delivery",
  });
  const [row] = await messages(f);
  expect({
    dismissed: !!closed?.inbox_dismissed_at,
    stashed: !!closed?.inbox_stashed_at,
    killGeneration: closed?.pending_kill_generation,
    settled,
    status: row?.status,
    delivery_status: row?.delivery_status,
  }).toEqual({
    dismissed: false,
    stashed: true,
    killGeneration: undefined,
    settled: { v: 1, status: "recorded" },
    status: "pending",
    delivery_status: "pending",
  });
});

test("T05 observed: a late retryable settle after killing a persistent anchor requeues the started message to pending", async () => {
  const f = await setupOwnedSession();
  await f.t.run(async ({ db }) => {
    await db.patch(f.conversation, { persistent: true });
    await syncSessionStart(db, f.conversation);
  });
  const { delivery } = await leasedDelivery(f, "t05-anchor-claim");
  await kill(f, false);
  const settled = await f.t.mutation(internal.edgeDelivery.settle, {
    ...delivery,
    outcome: "failed",
    retryable: true,
    detail: "anchor killed mid delivery",
  });
  const conv = await f.t.run(({ db }) => db.get(f.conversation));
  const [row] = await messages(f);
  expect({
    killed: !!conv?.inbox_killed_at,
    killGeneration: conv?.pending_kill_generation,
    settled,
    status: row?.status,
    delivery_status: row?.delivery_status,
  }).toEqual({
    killed: true,
    killGeneration: undefined,
    settled: { v: 1, status: "recorded" },
    status: "pending",
    delivery_status: "pending",
  });
});

for (const openPrompt of [false, true]) {
  test(`T05 observed: a close with a delivered message, a live lease and an open turn${openPrompt ? " holding a prompt" : ""} stashes the session`, async () => {
    const f = await setupOwnedSession();
    const grant = await f.claim(`t05-open-turn-${openPrompt}`);
    if (grant.status !== "granted") throw new Error("Expected a grant");
    await f.t.run(async ({ db }) => {
      await db.patch(f.message, {
        status: "delivered",
        delivery_status: "delivered",
      });
      await db.patch(f.conversation, {
        session_id: `sess-t05-open-turn-${openPrompt}`,
        message_count: 1,
        has_pending_messages: false,
      });
      await db.insert("messages", {
        conversation_id: f.conversation,
        role: "user",
        content: "hello",
        message_uuid: `msg-t05-open-turn-${openPrompt}`,
        timestamp: Date.now(),
      });
      const projection = await db
        .query("run_turn_projections")
        .withIndex("by_conversation_run", (q) =>
          q.eq("conversation_id", f.conversation).eq("run", 1),
        )
        .unique();
      if (!projection) throw new Error("Expected a turn projection");
      await db.patch(projection._id, {
        turn_ids: ["turn-open"],
        open_turn: {
          id: "turn-open",
          prompt_ids: openPrompt ? ["prompt-open"] : [],
          ...(openPrompt
            ? {
                prompt_details: [
                  { prompt_id: "prompt-open", kind: "permission" as const },
                ],
              }
            : {}),
        },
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
    const conv = await f.t.run(({ db }) => db.get(f.conversation));
    const card = await f.t.run(({ db }) => sessionStartOf(db, f.conversation));
    expect(conv?.inbox_dismissed_at).toBeUndefined();
    expect(conv?.inbox_stashed_at).toBe(closedAt);
    expect(card?.execution_stopped).toBe(false);
    expect(await listWork(f)).toHaveLength(1);
  });
}

test("T11 observed: kill cancels a pending fenced message and leaves a delivery-started one untouched", async () => {
  const f = await setupOwnedSession();
  await leasedDelivery(f, "t11-claim");
  const waiting = await f.t.run(async ({ db }) => {
    const head = (await db.get(f.head))!;
    const id = await db.insert("pending_messages", {
      conversation_id: f.conversation,
      from_user_id: f.owner,
      owner_user_id: f.owner,
      content: "waiting behind",
      status: "pending",
      created_at: start,
      retry_count: 0,
      client_id: "t11-waiting",
      delivery_id: "t11-waiting",
      delivery_protocol_version: 1,
      conversation_sequence: head.next_conversation_sequence,
      execution_epoch: 1,
      delivery_status: "pending",
    });
    await db.patch(f.head, {
      next_conversation_sequence: head.next_conversation_sequence + 1,
    });
    return id;
  });

  await kill(f);
  const rows = await f.t.run(async ({ db }) => ({
    started: await db.get(f.message),
    waiting: await db.get(waiting),
  }));
  expect(rows.waiting).toMatchObject({
    status: "cancelled",
    delivery_status: "cancelled-by-supersession",
  });
  expect(rows.started).toMatchObject({
    status: "pending",
    delivery_status: "delivery-started",
  });
});

describe("prompt and takeover traces", () => {
  beforeEach(() => {
    setSystemTime(new Date(start));
  });
  afterEach(() => {
    setSystemTime();
  });

  test("T12 observed: kill finishes the pending edge prompt answer", async () => {
    const f = await edgePromptFixture();
    const id = await f.answer();
    await kill(f);
    const rows = await f.rows();
    expect(rows).toMatchObject([{ _id: id }]);
    expect(rows[0]?.finished_at).toBeDefined();
  });

  test("T14 observed: deleting a session kills it, deletes the conversation, and the scheduled purge removes its execution rows", async () => {
    const f = await edgePromptFixture();
    await f.answer();
    await asUser(f.t, f.owner).mutation(api.sessionDelete.deleteSession, {
      conversation_id: f.conversation,
    });
    const afterDelete = await f.t.run(async ({ db }) => ({
      conv: await db.get(f.conversation),
      kills: (await db.query("daemon_commands").collect()).filter(
        (cmd) => cmd.command === "kill_session",
      ),
      scheduled: await db.system.query("_scheduled_functions").collect(),
    }));
    expect(afterDelete.conv).toBeNull();
    expect(afterDelete.kills).toHaveLength(1);
    expect(
      afterDelete.scheduled.filter(
        (job) => job.name === "sessionDelete:purgeConversationRows",
      ),
    ).toHaveLength(1);

    await f.t.mutation(internal.sessionDelete.purgeConversationRows, {
      conversation_id: f.conversation,
    });
    const left = await f.t.run(async ({ db }) => ({
      bindings: await db.query("execution_bindings").collect(),
      leases: await db.query("run_leases").collect(),
      heads: await db.query("conversation_execution_heads").collect(),
      answers: await db.query("edge_prompt_answers").collect(),
    }));
    expect(left).toEqual({ bindings: [], leases: [], heads: [], answers: [] });
  });

  test("T17 observed: a takeover ack after a kill is stale", async () => {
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
    const fence = await f.next();
    if (fence.status !== "takeover_fence")
      throw new Error("Expected takeover fence");

    await kill(f);
    const response = await f.t.fetch("/edge/v1/takeover.ack", {
      method: "POST",
      headers: { authorization: `Bearer ${f.bearer}` },
      body: JSON.stringify({
        ...f.fence,
        fence_id: fence.fence_id,
        turn: fence.turn,
        baton_token: fence.baton_token,
      }),
    });
    expect(await response.json()).toEqual({ v: 1, status: "stale" });
  });
});

test("T13 observed: stashing a live owned session with queued work keeps it executing", async () => {
  const f = await setupOwnedSession();
  await f.t.run(async ({ db }) => {
    await db.patch(f.conversation, { has_pending_messages: true });
    await syncSessionStart(db, f.conversation);
  });
  const stashedAt = Date.now();
  await asUser(f.t, f.owner).mutation(api.dispatch.dispatch, {
    action: "stashSession",
    args: [f.conversation],
    patches: {
      conversations: { [f.conversation]: { inbox_stashed_at: stashedAt } },
    },
  });
  const conv = await f.t.run(({ db }) => db.get(f.conversation));
  const card = await f.t.run(({ db }) => sessionStartOf(db, f.conversation));
  expect(conv?.inbox_stashed_at).toBe(stashedAt);
  expect(conv?.inbox_killed_at).toBeUndefined();
  expect(card?.execution_stopped).toBe(false);
  expect(await listWork(f)).toHaveLength(1);
});

test("T15 observed: making an owned session private leaves its binding, lease, and work unchanged", async () => {
  const f = await setupOwnedSession();
  const grant = await f.claim("t15-claim");
  if (grant.status !== "granted") throw new Error("Expected a grant");
  const snapshot = () =>
    f.t.run(async ({ db }) => ({
      binding: await db.get(f.binding),
      leases: await db.query("run_leases").collect(),
    }));
  const before = await snapshot();
  const workBefore = await listWork(f);

  await asUser(f.t, f.owner).mutation(api.conversationPrivacy.setPrivacy, {
    conversation_id: f.conversation,
    is_private: true,
  });

  expect(await snapshot()).toEqual(before);
  expect(await listWork(f)).toEqual(workBefore);
});

test("T16 observed: stop-and-send on a killed owned session revives the session and makes the message pending", async () => {
  const f = await setupOwnedSession();
  await kill(f);
  const result = await asUser(f.t, f.owner).mutation(
    api.sessionRestart.stopAndSendToSession,
    {
      conversation_id: f.conversation,
      content: "stop and send after kill",
      client_id: "t16-stop-send",
      pressed_at: start,
    },
  );
  expect(result).toEqual({ interrupted: false });
  const rows = await messages(f);
  const sent = rows.find((row) => row.client_id === "t16-stop-send");
  expect(sent).toMatchObject({ status: "pending" });
  const conv = await f.t.run(({ db }) => db.get(f.conversation));
  const card = await f.t.run(({ db }) => sessionStartOf(db, f.conversation));
  expect(conv?.inbox_killed_at).toBeUndefined();
  expect(card?.execution_stopped).toBe(false);
  expect(await listWork(f)).toHaveLength(1);
});

test("T19: safety drops owned work and reports stale to an existing lease", async () => {
  const f = await setupOwnedSession();
  const grant = await f.claim("t19-claim");
  if (grant.status !== "granted") throw new Error("Expected a grant");
  await f.t.run(async ({ db }) => {
    await db.patch(f.conversation, { pending_api_error_kind: "safety" });
    await syncSessionStart(db, f.conversation);
  });
  expect(await listWork(f)).toEqual([]);
  const claimed = await f.t.run((ctx) =>
    claimNextDeliveryInDb(ctx, f.owner, {
      conversationId: f.conversation,
      executionEpoch: 1,
      configurationRevision: 1,
      ownerDeviceId: machine,
      daemonBootId: boot,
      runtimeId: "runtime",
      fencingToken: grant.fencing_token,
      now: Date.now(),
    }),
  );
  expect(claimed).toEqual({ state: "busy", reason: "safety" });
  await expect(
    f.t.mutation(internal.edgeDelivery.next, {
      v: 1,
      bearer: f.bearer,
      session: f.conversation,
      run: grant.run,
      fencing_token: grant.fencing_token,
    }),
  ).resolves.toEqual({ v: 1, status: "stale" });
});

test("T14 observed: deleting a session while its binding is starting refuses the ready report as conversation-stopped", async () => {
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
  const caps = ownedRuntimeCapabilities();
  const daemon = {
    conversation_id: f.conversation,
    epoch: 1,
    owner_device_id: machine,
    daemon_boot_id: boot,
    protocol_version: 1,
    api_token: f.bearer,
  };
  expect(
    await f.t.mutation(api.executionBindings.claimExecutionStart, {
      ...daemon,
      configuration_revision: 1,
      required_capabilities: caps,
      proposed_operation_id: "t14-starting",
    }),
  ).toMatchObject({ state: "claimed" });
  await asUser(f.t, f.owner).mutation(api.sessionDelete.deleteSession, {
    conversation_id: f.conversation,
  });
  await expect(
    f.t.mutation(api.executionBindings.publishReadyBinding, {
      ...daemon,
      requested_agent: "codex",
      actual_agent: "codex",
      transport: "app-server",
      handle: ownedHandle,
      runtime_id: "thr_deleted_while_starting",
      operation_id: "t14-starting",
      applied_configuration_revision: 1,
      capabilities: caps,
    }),
  ).resolves.toMatchObject({ accepted: false, reason: "conversation-stopped" });
  expect((await f.t.run(({ db }) => db.get(f.binding)))?.state).toBe(
    "starting",
  );
});

test("a restart drain allows the lease holder to flush events and fences new delivery", async () => {
  const f = await setupOwnedSession();
  const grant = await f.claim("restart-drain");
  if (grant.status !== "granted") throw new Error("Expected a grant");
  const fence = f.requestFence(grant.fencing_token);
  const append = (seq: number, kind: "turn.started" | "turn.ended") =>
    f.t.mutation(internal.edgeRunLease.append, {
      ...fence,
      events_json: JSON.stringify([
        {
          v: 1,
          session: f.conversation,
          run: grant.run,
          seq,
          kind,
          turn: "draining",
          at: start,
          source: "provider",
          body: kind === "turn.ended" ? { reason: "interrupted" } : {},
        },
      ]),
    });
  expect(await append(1, "turn.started")).toMatchObject({ status: "appended" });
  await asUser(f.t, f.owner).mutation(api.sessionRestart.restartSession, {
    conversation_id: f.conversation,
  });
  expect((await f.t.run(({ db }) => db.get(f.head)))?.restart_generation).toBe(
    1,
  );
  expect(
    await f.t.mutation(internal.edgeDelivery.next, {
      v: 1,
      bearer: f.bearer,
      session: f.conversation,
      run: grant.run,
      fencing_token: grant.fencing_token,
    }),
  ).toEqual({ v: 1, status: "stale" });
  expect(await append(2, "turn.ended")).toMatchObject({
    status: "appended",
    through_seq: 2,
  });
  expect(
    await f.t.mutation(internal.edgeRunLease.release, fence),
  ).toMatchObject({ status: "released" });
  expect(await append(3, "turn.ended")).toMatchObject({ status: "stale" });
});
