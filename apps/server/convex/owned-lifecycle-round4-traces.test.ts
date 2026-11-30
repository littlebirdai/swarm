import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { OWNED_RUNTIMES } from "@codecast/agent-clients/executionBinding";
import {
  STEER_BATON_CAPABILITY,
  type CanonicalEvent,
} from "@codecast/edge-contract";
import { asUser } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import {
  boot,
  machine,
  setupRunLease,
  start,
} from "../test-helpers/run-lease.testkit";
import { api, internal } from "./_generated/api";
import { EXECUTION_PROTOCOL_CAPABILITIES } from "./executionBindings";
import { syncSessionStart } from "./lib/sessionStarts";

beforeEach(() => {
  setSystemTime(new Date(start));
});
afterEach(() => {
  setSystemTime();
});

const ownedHandle =
  OWNED_RUNTIMES.codex.checkpointPrefix +
  JSON.stringify({
    threadId: "thr_owned_round4",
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
    runtime_id: `thr_round4_${epoch}`,
    operation_id: operationId,
    applied_configuration_revision: 1,
    protocol_version: 1,
    capabilities: caps,
    api_token: f.bearer,
  });
}

function eventAppender(f: Fixture, fencingToken: string, run = 1) {
  return async (events: Omit<CanonicalEvent, "v" | "session" | "run">[]) =>
    f.t.mutation(internal.edgeRunLease.append, {
      ...f.requestFence(fencingToken, run),
      events_json: JSON.stringify(
        events.map((event) => ({
          v: 1,
          session: f.conversation,
          run,
          ...event,
        })),
      ),
    });
}

test("T50 observed: a driver's routine answer stays pending and is still handed out after the owner makes the session private", async () => {
  const f = await setupRunLease();
  const holder = await f.t.run(async ({ db }) => {
    const holder = await fixtureRows(db, "round4 prompt driver").user({
      name: "Driver",
    });
    await db.patch(f.conversation, { share_token: "round4-prompt" });
    await db.insert("share_redemptions", {
      conversation_id: f.conversation,
      user_id: holder,
      token: "round4-prompt",
      used_at: start,
    });
    await db.insert("session_participants", {
      conversation_id: f.conversation,
      user_id: holder,
      rung: "drive",
      granted_by: f.owner,
      revision: 1,
      updated_at: start,
    });
    await db.insert("claims", {
      conversation_id: f.conversation,
      kind: "steer",
      holder,
      token: 1,
      lease_until: start + 5_000,
    });
    return holder;
  });
  const lease = await f.claim("round4-prompt-run");
  if (lease.status !== "granted") throw new Error("Expected a lease");
  await f.t.run(({ db }) =>
    db.patch(f.binding, { edge_capabilities: [STEER_BATON_CAPABILITY] }),
  );
  const base = { source: "provider", turn: "turn", at: start } as const;
  expect(
    await eventAppender(
      f,
      lease.fencing_token,
    )([
      { ...base, seq: 1, kind: "turn.started", body: {} },
      {
        ...base,
        seq: 2,
        kind: "prompt.opened",
        body: {
          prompt_id: "routine",
          kind: "question",
          summary: "Choose the output",
        },
      },
      {
        ...base,
        seq: 3,
        kind: "context",
        body: {
          data: {
            prompt_id: "routine",
            questions: [{ id: "choice", is_secret: false }],
          },
        },
      },
    ] as Omit<CanonicalEvent, "v" | "session" | "run">[]),
  ).toMatchObject({ status: "appended" });
  const leaseId = (await f.t.run(({ db }) => db.query("run_leases").unique()))!
    ._id;
  const id = await asUser(f.t, holder).mutation(api.permissions.answerPrompt, {
    conversation_id: f.conversation,
    run: 1,
    turn_id: "turn",
    lease_id: leaseId,
    prompt_id: "routine",
    answer: { answers: { choice: { answers: ["Short"] } } },
  });
  await asUser(f.t, f.owner).mutation(api.conversationPrivacy.setPrivacy, {
    conversation_id: f.conversation,
    is_private: true,
  });
  const rows = await f.t.run(({ db }) =>
    db.query("edge_prompt_answers").collect(),
  );
  expect(rows).toMatchObject([{ _id: id, actor_user_id: holder }]);
  expect(rows[0]?.finished_at).toBeUndefined();
  expect(
    await f.t.mutation(internal.permissions.nextEdgePromptAnswer, {
      bearer: f.bearer,
      machine,
      boot,
    }),
  ).toMatchObject({
    status: "command",
    command_id: id,
    args: { by: { kind: "person", id: holder } },
  });
});

test("T56 observed: a stop-and-send row stays held after the interrupted turn ends on the edge", async () => {
  const f = await setupOwnedSession();
  const grant = await f.claim("t56-claim");
  if (grant.status !== "granted") throw new Error("Expected a grant");
  const append = eventAppender(f, grant.fencing_token);
  await append([
    {
      source: "provider",
      turn: "t56-turn",
      at: start,
      seq: 1,
      kind: "turn.started",
      body: {},
    },
  ] as Omit<CanonicalEvent, "v" | "session" | "run">[]);
  await f.t.run(async ({ db }) => {
    await db.delete(f.message);
    await db.insert("managed_sessions", {
      session_id: "t56-session",
      conversation_id: f.conversation,
      user_id: f.owner,
      pid: 1,
      started_at: start,
      last_heartbeat: start,
      agent_status: "working",
      agent_status_updated_at: start,
    });
  });
  const result = await asUser(f.t, f.owner).mutation(
    api.sessionRestart.stopAndSendToSession,
    {
      conversation_id: f.conversation,
      content: "stop then send",
      client_id: "t56-stop-send",
      pressed_at: start,
    },
  );
  expect(result).toEqual({ interrupted: true });
  const escapes = await f.t.run(async ({ db }) =>
    (await db.query("daemon_commands").collect()).filter(
      (cmd) => cmd.command === "escape",
    ),
  );
  expect(JSON.parse(escapes[0]!.args)).toMatchObject({ release_queued: true });

  expect(
    await append([
      {
        source: "provider",
        turn: "t56-turn",
        at: start,
        seq: 2,
        kind: "turn.ended",
        body: { reason: "interrupted" },
      },
    ] as Omit<CanonicalEvent, "v" | "session" | "run">[]),
  ).toMatchObject({ status: "appended" });
  const row = await f.t.run(async ({ db }) =>
    (await db.query("pending_messages").collect()).find(
      (message) => message.client_id === "t56-stop-send",
    ),
  );
  expect(row).toMatchObject({ status: "held", queued: true });
});

test("T57 observed: a startup kill mints epoch 2 without an event cursor until a lease claim, and the grant carries last_event_seq only", async () => {
  const f = await requestedSession();
  expect(await claimStart(f, 1, "t57-op-1")).toMatchObject({
    state: "claimed",
  });
  await asUser(f.t, f.owner).mutation(api.sessionRestart.killSession, {
    conversation_id: f.conversation,
    mark_completed: true,
  });
  await publishReady(f, 1, "t57-op-1");
  expect((await f.t.run(({ db }) => db.get(f.head)))?.current_epoch).toBe(2);
  const cursor = () =>
    f.t.run(({ db }) =>
      db
        .query("run_event_cursors")
        .withIndex("by_conversation_run", (q) =>
          q.eq("conversation_id", f.conversation).eq("run", 2),
        )
        .unique(),
    );
  expect(await cursor()).toBeNull();
  await asUser(f.t, f.owner).mutation(api.sessionRestart.restartSession, {
    conversation_id: f.conversation,
  });
  expect(await claimStart(f, 2, "t57-op-2")).toMatchObject({
    state: "claimed",
  });
  expect(await publishReady(f, 2, "t57-op-2")).toMatchObject({
    accepted: true,
  });
  expect(await cursor()).toBeNull();
  const grant = await f.claim("t57-claim");
  if (grant.status !== "granted") throw new Error("Expected a grant");
  expect(grant.run).toBe(2);
  expect(grant).toHaveProperty("last_event_seq");
  expect(grant).not.toHaveProperty("base_event_seq");
  expect(await cursor()).not.toBeNull();
});

test("T58 observed: a new boot without the starting operation id stays busy START_ALREADY_CLAIMED", async () => {
  const f = await requestedSession();
  expect(await claimStart(f, 1, "t58-op-x")).toMatchObject({
    state: "claimed",
  });
  await f.t.mutation(api.executionBindings.registerExecutionDaemonBoot, {
    owner_device_id: machine,
    daemon_boot_id: "t58-boot-b",
    api_token: f.bearer,
    owned_agents: ["codex"],
  });
  for (const attempt of ["t58-op-y", "t58-op-y-again"])
    expect(await claimStart(f, 1, attempt, "t58-boot-b")).toMatchObject({
      state: "busy",
      failure: { code: "START_ALREADY_CLAIMED" },
    });
  const binding = await f.t.run(({ db }) => db.get(f.binding));
  expect(binding).toMatchObject({
    state: "starting",
    operation_id: "t58-op-x",
    daemon_boot_id: boot,
  });
});

test("T59 observed: stashing an owned session with no work reaps it and leaves the open turn", async () => {
  const f = await setupOwnedSession();
  const grant = await f.claim("t59-claim");
  if (grant.status !== "granted") throw new Error("Expected a grant");
  await eventAppender(
    f,
    grant.fencing_token,
  )([
    {
      source: "provider",
      turn: "t59-turn",
      at: start,
      seq: 1,
      kind: "turn.started",
      body: {},
    },
  ] as Omit<CanonicalEvent, "v" | "session" | "run">[]);
  await f.t.run(async ({ db }) => {
    await db.delete(f.message);
    await db.patch(f.conversation, { has_pending_messages: false });
  });
  await asUser(f.t, f.owner).mutation(api.dispatch.dispatch, {
    action: "stashSession",
    args: [f.conversation],
    patches: {
      conversations: { [f.conversation]: { inbox_stashed_at: start } },
    },
  });
  const state = await f.t.run(async ({ db }) => ({
    conv: await db.get(f.conversation),
    kills: (await db.query("daemon_commands").collect()).filter(
      (cmd) => cmd.command === "kill_session",
    ),
    projection: await db
      .query("run_turn_projections")
      .withIndex("by_conversation_run", (q) =>
        q.eq("conversation_id", f.conversation).eq("run", 1),
      )
      .unique(),
  }));
  expect(state.conv?.inbox_stashed_at).toBe(start);
  expect(state.conv?.inbox_killed_at).toBeGreaterThan(0);
  expect(state.conv?.status).toBe("completed");
  expect(state.kills).toHaveLength(1);
  expect(state.projection?.open_turn).toMatchObject({ id: "t59-turn" });
});
