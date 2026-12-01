import { registerFixtureBoot } from "../test-helpers/execution-boot.testkit";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { OWNED_RUNTIMES } from "@codecast/agent-clients/executionBinding";
import {
  STEER_BATON_CAPABILITY,
  type CanonicalEvent,
} from "@codecast/edge-contract";
import { asUser, requireFixture } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import {
  boot,
  machine,
  ownedRuntimeCapabilities,
  setupRunLease,
  start,
} from "../test-helpers/run-lease.testkit";
import { api, internal } from "./_generated/api";
import { appendRunEvents } from "./lib/edge/runEvents";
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
const caps = ownedRuntimeCapabilities();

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

test("T56 observed: turn end releases the stop-and-send row", async () => {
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
  expect(
    JSON.parse(requireFixture(escapes[0]?.args, "escape command arguments")),
  ).toMatchObject({ release_queued: true });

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
  expect(row).toMatchObject({ status: "pending", queued: true });
});

test("T57 observed: a startup kill seeds the cursor and the lease grant carries the event floor", async () => {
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
  expect(await cursor()).toMatchObject({
    base_event_seq: 0,
    last_event_seq: 0,
  });
  await asUser(f.t, f.owner).mutation(api.sessionRestart.restartSession, {
    conversation_id: f.conversation,
  });
  expect(await claimStart(f, 2, "t57-op-2")).toMatchObject({
    state: "claimed",
  });
  expect(await publishReady(f, 2, "t57-op-2")).toMatchObject({
    accepted: true,
  });
  expect(await cursor()).toMatchObject({
    base_event_seq: 0,
    last_event_seq: 0,
  });
  const grant = await f.claim("t57-claim");
  if (grant.status !== "granted") throw new Error("Expected a grant");
  expect(grant.run).toBe(2);
  expect(grant).toHaveProperty("last_event_seq");
  expect(grant.base_event_seq).toBe(0);
  expect(await cursor()).not.toBeNull();
});

test("T58 observed: a reconciled boot adopts startup once and fences the previous operation", async () => {
  const f = await requestedSession();
  expect(await claimStart(f, 1, "t58-op-x")).toMatchObject({
    state: "claimed",
  });
  await registerFixtureBoot(f.t, {
    owner_device_id: machine,
    daemon_boot_id: "t58-boot-b",
    api_token: f.bearer,
    owned_agents: ["codex"],
  });
  expect(await claimStart(f, 1, "t58-op-y", "t58-boot-b")).toMatchObject({
    state: "claimed",
    operationId: "t58-op-y",
  });
  for (const attempt of ["t58-op-x", "t58-op-y-again"])
    expect(await claimStart(f, 1, attempt, "t58-boot-b")).toMatchObject({
      state: "busy",
      failure: { code: "START_ALREADY_CLAIMED" },
    });
  const binding = await f.t.run(({ db }) => db.get(f.binding));
  expect(binding).toMatchObject({
    state: "starting",
    operation_id: "t58-op-y",
    daemon_boot_id: "t58-boot-b",
  });
});

test("T59 observed: stashing an owned session with no work reaps it and clears the open turn", async () => {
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
  expect(state.kills).toHaveLength(0);
  expect(state.projection?.open_turn).toBeNull();
});

test.each(["ready", "pre-effect failure"] as const)(
  "a stopped conversation retires a planned successor after a late %s report",
  async (report) => {
    const f = await setupOwnedSession();
    const successor = await f.t.run(async ({ db }) => {
      const { _id, _creationTime, ...current } = (await db.get(f.binding))!;
      await db.patch(f.head, {
        pending_epoch: 2,
        admission_epoch: 2,
        pending_policy: "drain-current",
        pending_requested_at_sequence: 2,
      });
      return db.insert("execution_bindings", {
        ...current,
        epoch: 2,
        state: "starting",
        operation_id: "successor-caught-by-stop",
      });
    });
    await asUser(f.t, f.owner).mutation(api.sessionRestart.killSession, {
      conversation_id: f.conversation,
      mark_completed: true,
    });
    if (report === "ready") {
      expect(await publishReady(f, 2, "successor-caught-by-stop")).toEqual({
        accepted: false,
        reason: "conversation-stopped",
      });
    } else {
      expect(
        await f.t.mutation(
          api.executionBindings.publishStartFailedBeforeEffect,
          {
            conversation_id: f.conversation,
            epoch: 2,
            owner_device_id: machine,
            daemon_boot_id: boot,
            configuration_revision: 1,
            operation_id: "successor-caught-by-stop",
            failure_code: "spawn-failed",
            failure_message: "the runtime did not start",
            failure_retryable: false,
            api_token: f.bearer,
          },
        ),
      ).toEqual({ accepted: true });
      expect(await f.t.run(({ db }) => db.get(successor))).toMatchObject({
        pre_ready_disposition: "no-runtime-proven",
      });
    }
    expect(await f.t.run(({ db }) => db.get(successor))).toMatchObject({
      state: "stopped",
    });
    const head = await f.t.run(({ db }) => db.get(f.head));
    expect(head).toMatchObject({ current_epoch: 1, admission_epoch: 1 });
    expect(head?.pending_epoch).toBeUndefined();
    expect(
      await f.t.run(({ db }) => db.query("execution_bindings").collect()),
    ).toHaveLength(2);
    await f.t.run(({ db }) => db.patch(f.binding, { state: "stopped" }));
    expect(
      await asUser(f.t, f.owner).mutation(api.sessionRestart.restartSession, {
        conversation_id: f.conversation,
      }),
    ).toMatchObject({ outcome: "minted", epoch: 3 });
    expect(await f.t.run(({ db }) => db.get(successor))).toMatchObject({
      state: "stopped",
    });
  },
);

test.each(["non-owned", "stopped owned"] as const)(
  "turn completion preserves queued rows for a %s fenced session",
  async (state) => {
    const f =
      state === "non-owned" ? await setupRunLease() : await setupOwnedSession();
    const grant = await f.claim("queued-row-turn");
    if (grant.status !== "granted") throw new Error("Expected a grant");
    const base = {
      v: 1,
      session: f.conversation,
      run: 1,
      source: "provider",
      turn: "held-turn",
      at: start,
    } as const;
    expect(
      await eventAppender(
        f,
        grant.fencing_token,
      )([{ ...base, seq: 1, kind: "turn.started", body: {} }]),
    ).toMatchObject({ status: "appended" });
    await f.t.run(async (ctx) => {
      const { db } = ctx;
      if (state === "stopped owned")
        await db.patch(f.conversation, { execution_stopped: true });
      await db.patch(f.message, { status: "held", queued: true });
      const lease = (await db.query("run_leases").unique())!;
      const binding = (await db.get(f.binding))!;
      expect(
        await appendRunEvents(
          ctx,
          binding,
          [
            {
              ...base,
              seq: 2,
              kind: "turn.ended",
              body: { reason: "interrupted" },
            },
          ],
          start,
          undefined,
          lease._id,
        ),
      ).toMatchObject({ status: "appended", through_seq: 2 });
    });
    expect(await f.t.run(({ db }) => db.get(f.message))).toMatchObject({
      status: "held",
      queued: true,
    });
  },
);
