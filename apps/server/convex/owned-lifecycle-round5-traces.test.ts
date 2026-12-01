import { registerFixtureBoot } from "../test-helpers/execution-boot.testkit";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { OWNED_RUNTIMES } from "@codecast/agent-clients/executionBinding";
import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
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
    threadId: "thr_owned_round5",
    sandbox: "read-only",
    approvalPolicy: "on-request",
  });
const caps = ownedRuntimeCapabilities();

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

async function deletedWhileStarting(operationId: string) {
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
  expect(
    await f.t.mutation(api.executionBindings.claimExecutionStart, {
      conversation_id: f.conversation,
      epoch: 1,
      owner_device_id: machine,
      daemon_boot_id: boot,
      configuration_revision: 1,
      protocol_version: 1,
      required_capabilities: caps,
      proposed_operation_id: operationId,
      api_token: f.bearer,
    }),
  ).toMatchObject({ state: "claimed" });
  await asUser(f.t, f.owner).mutation(api.sessionDelete.deleteSession, {
    conversation_id: f.conversation,
  });
  return f;
}

test("T64 observed: after deleting a conversation whose binding is starting, a start failure report is refused", async () => {
  const f = await deletedWhileStarting("t64-failed");
  await expect(
    f.t.mutation(api.executionBindings.publishStartFailedBeforeEffect, {
      conversation_id: f.conversation,
      epoch: 1,
      owner_device_id: machine,
      daemon_boot_id: boot,
      configuration_revision: 1,
      operation_id: "t64-failed",
      failure_code: "spawn-failed",
      failure_message: "the runtime did not start",
      failure_retryable: false,
      api_token: f.bearer,
    }),
  ).resolves.toEqual({ accepted: false });
  expect((await f.t.run(({ db }) => db.get(f.binding)))?.state).toBe(
    "starting",
  );
});

test("T64 observed: after deleting a conversation whose binding is starting, a disposition report is refused", async () => {
  const f = await deletedWhileStarting("t64-dispose");
  await expect(
    f.t.mutation(api.executionBindings.disposePreReadyBinding, {
      conversation_id: f.conversation,
      epoch: 1,
      expected_state: "starting",
      configuration_revision: 1,
      owner_device_id: machine,
      daemon_boot_id: boot,
      operation_id: "t64-dispose",
      inspection: "proven-no-effect",
      evidence: "no process was started",
      api_token: f.bearer,
    }),
  ).resolves.toEqual({ accepted: false });
  expect((await f.t.run(({ db }) => db.get(f.binding)))?.state).toBe(
    "starting",
  );
});

test("T65 observed: a fast turn started and ended in one append batch finishes the pending answer and clears the takeover", async () => {
  const f = await setupOwnedSession();
  const grant = await f.claim("t65-claim");
  if (grant.status !== "granted") throw new Error("Expected a grant");
  const turn = "t65-fast-turn";
  const { answer, claim } = await f.t.run(async ({ db }) => {
    const other = await fixtureRows(db, "t65 takeover owner").user();
    const lease = (await db.query("run_leases").unique())!;
    const answer = await db.insert("edge_prompt_answers", {
      conversation_id: f.conversation,
      run: 1,
      lease_id: lease._id,
      turn_id: turn,
      prompt_id: "t65-prompt",
      owner_user_id: f.owner,
      actor_user_id: f.owner,
      device_id: machine,
      boot,
      request_key: "t65-request",
      prompt_digest: `sha256:${"0".repeat(64)}`,
      answer: { type: "allow" },
    });
    const claim = await db.insert("claims", {
      conversation_id: f.conversation,
      kind: "steer",
      holder: other,
      token: 1,
      lease_until: start + 60_000,
      takeover: {
        id: "t65-fence",
        run: 1,
        turn,
        start_event_seq: 1,
        baton_token: null,
        new_baton_token: 1,
        owner: other,
        previous_holder: f.owner,
        state: "recorded",
      },
    });
    return { answer, claim };
  });
  const base = {
    v: 1,
    session: f.conversation,
    run: 1,
    source: "provider",
    turn,
    at: start,
  } as const;
  expect(
    await f.t.mutation(internal.edgeRunLease.append, {
      ...f.requestFence(grant.fencing_token),
      events_json: JSON.stringify([
        { ...base, seq: 1, kind: "turn.started", body: {} },
        { ...base, seq: 2, kind: "turn.ended", body: { reason: "completed" } },
      ]),
    }),
  ).toMatchObject({ status: "appended" });
  const state = await f.t.run(async ({ db }) => ({
    answer: await db.get(answer),
    claim: await db.get(claim),
    projection: await db
      .query("run_turn_projections")
      .withIndex("by_conversation_run", (q) =>
        q.eq("conversation_id", f.conversation).eq("run", 1),
      )
      .unique(),
  }));
  expect(state.projection?.open_turn).toBeNull();
  expect(state.answer?.finished_at).toBeDefined();
  expect(state.claim?.takeover).toBeUndefined();
});

test("T66 observed: renewing a live owned lease writes the managed session heartbeat", async () => {
  const f = await setupOwnedSession();
  const session = await f.t.run(({ db }) =>
    db.insert("managed_sessions", {
      session_id: "t66-session",
      conversation_id: f.conversation,
      user_id: f.owner,
      pid: 1,
      started_at: start - 120_000,
      last_heartbeat: start - 120_000,
    }),
  );
  const grant = await f.claim("t66-claim");
  if (grant.status !== "granted") throw new Error("Expected a grant");
  const heartbeats = () =>
    f.t.run(async ({ db }) => ({
      session: await db.get(session),
      rows: (await db.query("session_heartbeats").collect()).filter(
        (row) => row.managed_session_id === session,
      ),
    }));
  const before = await heartbeats();
  setSystemTime(new Date(start + 10_000));
  expect(
    await f.t.mutation(
      internal.edgeRunLease.renew,
      f.requestFence(grant.fencing_token),
    ),
  ).toMatchObject({ status: "renewed" });
  const after = await heartbeats();
  expect(before.rows).toEqual([]);
  expect(after.rows).toMatchObject([{ heartbeat_at: start + 10_000 }]);
  expect(after.session?.liveness_lease).toBeDefined();
});
