import { expect, test } from "bun:test";
import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import { asUser } from "../test-helpers/database.testkit";
import { registerFixtureBoot } from "../test-helpers/execution-boot.testkit";
import {
  boot,
  machine,
  setupRunLease,
} from "../test-helpers/run-lease.testkit";
import { api, internal } from "./_generated/api";
import { EXECUTION_PROTOCOL_CAPABILITIES } from "./executionBindings";

const capabilities = [
  ...EXECUTION_PROTOCOL_CAPABILITIES,
  STEER_BATON_CAPABILITY,
];

async function recoverable(state: "start-ambiguous" | "quarantined" | "ready") {
  const fixture = await setupRunLease();
  const { t, binding, bearer, message, conversation } = fixture;
  await registerFixtureBoot(t, {
    api_token: bearer,
    owner_device_id: machine,
    daemon_boot_id: boot,
    owned_agents: ["codex"],
  });
  await t.run(async ({ db }) => {
    await db.delete(message);
    await db.patch(binding, {
      state,
      required_capabilities: capabilities,
      capabilities,
      ...(state === "start-ambiguous"
        ? { suspected_runtime_id: "runtime" }
        : {}),
    });
    await db.patch(conversation, { has_pending_messages: false });
  });
  const owned = asUser(t, fixture.owner);
  const restart = (request_id: string) =>
    owned.mutation(api.sessionRestart.restartSession, {
      conversation_id: conversation,
      request_id,
    });
  const repair = (request_id: string) =>
    owned.mutation(api.sessionRestart.repairSession, {
      conversation_id: conversation,
      request_id,
    });
  const work = () =>
    t
      .query(api.executionBindings.listExecutionWork, {
        api_token: bearer,
        owner_device_id: machine,
        daemon_boot_id: boot,
        protocol_version: 1,
        capabilities,
      })
      .then((result) => result.work);
  const stateOf = () => t.run(({ db }) => db.get(fixture.head));
  return { ...fixture, restart, repair, work, stateOf };
}

test("a requested recovery mints once when a startup proof arrives", async () => {
  const f = await recoverable("start-ambiguous");
  expect((await f.work())[0]?.bindings[0]?.disposal).toBeUndefined();
  const first = await f.restart("prove-start");
  expect(first).toMatchObject({ outcome: "needs_proof", epoch: 1 });
  expect((await f.work())[0]?.bindings[0]).toMatchObject({
    disposal: "needs-proof",
    operationId: "operation",
    suspectedRuntimeId: "runtime",
  });
  const proof = {
    conversation_id: f.conversation,
    epoch: 1,
    expected_state: "start-ambiguous" as const,
    configuration_revision: 1,
    operation_id: "operation",
    owner_device_id: machine,
    daemon_boot_id: boot,
    inspection: "proven-no-effect" as const,
    evidence: "The provider process exited",
    api_token: f.bearer,
  };
  await expect(
    f.t.mutation(api.executionBindings.disposePreReadyBinding, {
      ...proof,
      operation_id: "stale-operation",
    }),
  ).rejects.toThrow("EXECUTION_OPERATION_FENCE_MISMATCH");
  expect(await f.stateOf()).toMatchObject({
    current_epoch: 1,
    pending_recovery_mint: true,
  });
  for (let replay = 0; replay < 2; replay++)
    expect(
      await f.t.mutation(api.executionBindings.disposePreReadyBinding, proof),
    ).toEqual({ state: "stopped" });
  expect(await f.stateOf()).toMatchObject({
    current_epoch: 2,
    admission_epoch: 2,
  });
  expect((await f.stateOf())?.pending_recovery_mint).toBeUndefined();
  await expect(
    f.t.mutation(api.executionBindings.disposePreReadyBinding, {
      ...proof,
      evidence: "Different evidence for a superseded epoch",
    }),
  ).rejects.toThrow("EXECUTION_EPOCH_FENCE_MISMATCH");
  expect(await f.repair("prove-start")).toEqual(first);
});

test.each(["restart", "repair"] as const)(
  "%s allows a quarantine proof for the exact runtime and boot",
  async (action) => {
    const f = await recoverable("quarantined");
    expect(await f[action]("quarantine")).toMatchObject({
      outcome: action === "restart" ? "needs_proof" : "minted",
      epoch: action === "restart" ? 1 : 2,
    });
    if (action === "repair")
      expect((await f.stateOf())?.orphan_warning_epoch).toBe(1);
    const proof = {
      bearer: f.bearer,
      machine,
      boot,
      session: f.conversation,
      run: 1,
      runtime_id: "runtime",
    };
    expect(
      await f.t.mutation(internal.edgeOwnedLaunch.confirmQuarantinedStopped, {
        ...proof,
        boot: "stale",
      }),
    ).toMatchObject({ status: "stale" });
    expect(
      await f.t.mutation(internal.edgeOwnedLaunch.confirmQuarantinedStopped, {
        ...proof,
        runtime_id: "different",
      }),
    ).toMatchObject({ status: "stale" });
    expect(
      await f.t.mutation(
        internal.edgeOwnedLaunch.confirmQuarantinedStopped,
        proof,
      ),
    ).toMatchObject({ status: "recorded" });
    expect(await f.stateOf()).toMatchObject({
      current_epoch: 2,
      admission_epoch: 2,
    });
    expect((await f.stateOf())?.orphan_warning_epoch).toBeUndefined();
  },
);

test("runtime disposition releases the lease in the same transaction", async () => {
  const f = await recoverable("ready");
  const grant = await f.claim("disposing");
  if (grant.status !== "granted") throw new Error("Expected a run lease");
  const before = await f.t.run(({ db }) => db.query("run_leases").unique());
  expect(before?.released_at).toBeUndefined();
  expect(
    await f.t.mutation(api.executionBindings.publishRuntimeDisposition, {
      conversation_id: f.conversation,
      epoch: 1,
      configuration_revision: 1,
      owner_device_id: machine,
      daemon_boot_id: boot,
      runtime_id: "runtime",
      disposition: "quarantined",
      reason: "Provider exited unexpectedly",
      fencing_token: grant.fencing_token,
      api_token: f.bearer,
    }),
  ).toEqual({ accepted: true });
  const after = await f.t.run(({ db }) => db.query("run_leases").unique());
  expect(after?.released_at).toBeDefined();
  expect(
    await f.t.mutation(
      internal.edgeRunLease.release,
      f.requestFence(grant.fencing_token),
    ),
  ).toMatchObject({ status: "stale" });
});

test("a human send after stop fences the preceding lease until the old process closes", async () => {
  const f = await recoverable("ready");
  const grant = await f.claim("before-stop");
  if (grant.status !== "granted") throw new Error("Expected a run lease");

  const owner = asUser(f.t, f.owner);
  await owner.mutation(api.sessionRestart.killSession, {
    conversation_id: f.conversation,
    mark_completed: true,
  });
  await owner.mutation(api.pendingMessages.sendMessageToSession, {
    conversation_id: f.conversation,
    content: "Continue after stopping",
    client_id: "after-stop",
    human: true,
  });

  expect(await f.stateOf()).toMatchObject({
    current_epoch: 1,
    restart_generation: 1,
    resume_generation: 1,
  });
  expect(await f.claim("before-stop")).toMatchObject({ status: "stale" });
  expect(await f.claim("after-stop")).toMatchObject({ status: "busy" });

  const fence = f.requestFence(grant.fencing_token);
  expect(await f.t.mutation(internal.edgeRunLease.renew, fence)).toMatchObject({
    status: "stale",
  });
  expect(
    await f.t.mutation(internal.edgeRunLease.renew, {
      ...fence,
      stopping: true,
    }),
  ).toMatchObject({ status: "renewed" });
  expect(
    await f.t.mutation(internal.edgeRunLease.release, fence),
  ).toMatchObject({
    status: "released",
  });
  expect(await f.claim("after-stop")).toMatchObject({ status: "granted" });
});

test.each([true, false])(
  "an account switch uses the owned lifecycle with continue %s",
  async (sendContinue) => {
    const f = await recoverable("ready");
    await f.t.run(({ db }) =>
      db.patch(f.binding, { requested_agent: "claude" }),
    );
    const args = {
      conversation_id: f.conversation,
      api_token: f.bearer,
      send_continue: sendContinue,
    };
    expect(
      await f.t.mutation(api.cliSessionActions.restartOwnedSessionForAccount, {
        ...args,
        api_token: f.wrongDevice,
      }),
    ).toBe(false);
    expect(
      await f.t.mutation(
        api.cliSessionActions.restartOwnedSessionForAccount,
        args,
      ),
    ).toBe(true);
    const conversation = await f.t.run(({ db }) => db.get(f.conversation));
    if (sendContinue) expect(conversation?.execution_stopped).toBe(true);
    else expect((await f.stateOf())?.restart_generation).toBe(1);
    expect(
      await f.t.run(({ db }) => db.query("daemon_commands").collect()),
    ).toEqual([]);
  },
);
