import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { asUser } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import {
  capabilities,
  moveDriverFixture,
  targetBoot,
} from "../test-helpers/move-driver.testkit";
import { boot, machine, start } from "../test-helpers/run-lease.testkit";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { claimNextDeliveryInDb } from "./executionBindings";
import { MOVE_PROOF_WAIT_MS } from "./lib/edge/device-move-proof.rules";
import { recordOwnerDeviceMove } from "./lib/edge/device-move-entry.state";
import {
  MOVE_FILES_MAX_MS,
  MOVE_FILES_POLL_MS,
} from "./lib/edge/device-move-files.state";
import {
  MOVED_PROJECT_PATH,
  finishMoveFiles,
} from "../test-helpers/move-files.testkit";

beforeEach(() => {
  jest.useFakeTimers({ now: start });
});
afterEach(() => {
  jest.useRealTimers();
});

type Fixture = Awaited<ReturnType<typeof moveDriverFixture>>;

async function sourceLease(f: Fixture, claimId = "careful-source") {
  const lease = await f.claim(claimId);
  if (lease.status !== "granted") throw new Error("Expected a source lease");
  return lease;
}

function record(f: Fixture) {
  return f.t.mutation(internal.edgeRunLease.recordMove, {
    ...f.target,
    destination_runner_id: f.runner,
  });
}

function sourceWork(f: Fixture, daemonBoot = boot) {
  return f.t.query(api.executionBindings.listExecutionWork, {
    api_token: f.bearer,
    owner_device_id: machine,
    daemon_boot_id: daemonBoot,
    protocol_version: 1,
    capabilities,
  });
}

async function stop(
  f: Fixture,
  moveId: string,
  fencingToken: string,
  overrides: Record<string, unknown> = {},
  bearer: string | null = f.bearer,
) {
  const response = await f.t.fetch("/edge/v1/move.source-stopped", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify({
      v: 1,
      session: f.conversation,
      run: 1,
      fencing_token: fencingToken,
      move_id: moveId,
      boot,
      runtime: "runtime",
      ...overrides,
    }),
  });
  return { status: response.status, body: await response.json() };
}

function renewSource(f: Fixture, fencingToken: string) {
  return f.t.mutation(internal.edgeRunLease.renew, {
    bearer: f.bearer,
    conversation_id: f.conversation,
    run: 1,
    fencing_token: fencingToken,
  });
}

function deliverOn(
  f: Fixture,
  runner: Id<"users">,
  destination: {
    epoch: number;
    device: string;
    boot: string;
    runtime: string;
    revision: number;
  },
  fencingToken: string,
) {
  return f.t.run((ctx) =>
    claimNextDeliveryInDb(ctx, runner, {
      conversationId: f.conversation,
      executionEpoch: destination.epoch,
      configurationRevision: destination.revision,
      ownerDeviceId: destination.device,
      daemonBootId: destination.boot,
      runtimeId: destination.runtime,
      fencingToken,
      now: Date.now(),
    }),
  );
}

async function destinationLease(
  f: Fixture,
  bearer: string,
  device: string,
  daemonBoot: string,
) {
  const lease = await f.t.mutation(internal.edgeRunLease.claim, {
    bearer,
    conversation_id: f.conversation,
    machine: device,
    boot: daemonBoot,
    claim_id: "careful-destination",
  });
  if (lease.status !== "granted")
    throw new Error("Expected a destination lease");
  return lease;
}

function ownSourceComputer(f: Fixture) {
  return f.t.run(async ({ db }) => {
    await fixtureRows(db, "careful source computer").device(f.owner, {
      device_id: machine,
      label: "Laptop",
      last_seen: start,
    });
  });
}

async function failedMove(
  f: Fixture,
  files: { error?: string; remotePath?: string } = {},
) {
  await ownSourceComputer(f);
  const lease = await sourceLease(f);
  const moveId = await record(f);
  expect(await stop(f, moveId, lease.fencing_token)).toMatchObject({
    body: { status: "recorded" },
  });
  await f.pulse();
  await finishMoveFiles(f.t, files);
  await f.t.finishAllScheduledFunctions(() => jest.runOnlyPendingTimers());
  const head = await f.readHead();
  expect(head?.device_move?.driver).toMatchObject({ step: "failed" });
  return {
    lease,
    failed: {
      move_id: head!.device_move!.move_id!,
      revision: head!.device_move!.driver!.revision,
    },
  };
}

test("a careful move stops the source, then moves the queue and delivers it once on the destination", async () => {
  const f = await moveDriverFixture();
  const lease = await sourceLease(f);
  const moveId = await record(f);
  expect(await sourceWork(f)).toMatchObject([
    { conversationId: f.conversation, moveSource: { moveId, epoch: 1 } },
  ]);
  expect(await f.next()).toMatchObject([{ status: "waiting_idle" }]);
  expect((await sourceWork(f, "another boot"))[0]).not.toHaveProperty(
    "moveSource",
  );
  await expect(f.deliver(lease.fencing_token)).rejects.toThrow();
  await f.pulse();
  expect(await f.nextBinding()).toBeNull();

  expect(await stop(f, moveId, lease.fencing_token)).toEqual({
    status: 200,
    body: { v: 1, status: "recorded" },
  });
  expect(await stop(f, moveId, lease.fencing_token)).toEqual({
    status: 200,
    body: { v: 1, status: "duplicate" },
  });
  expect((await sourceWork(f))[0]).not.toHaveProperty("moveSource");
  await f.pulse();
  expect(await f.nextBinding()).toBeNull();
  expect(await f.next()).toMatchObject([{ status: "transferring" }]);
  await finishMoveFiles(f.t);
  await f.pulse(MOVE_FILES_POLL_MS);
  expect(await f.nextBinding()).toBeNull();
  expect((await f.readHead())?.device_move?.files?.project_path).toBe(
    MOVED_PROJECT_PATH,
  );
  await f.pulse(MOVE_FILES_POLL_MS);
  expect((await f.nextBinding())?.project_path).toBe(MOVED_PROJECT_PATH);
  await f.announceReady();
  await f.t.finishAllScheduledFunctions(() => jest.runOnlyPendingTimers());

  const head = await f.readHead();
  expect(head).toMatchObject({ current_epoch: 2, owner_user_id: f.runner });
  expect(head?.device_move).toBeUndefined();
  expect(await f.queue()).toMatchObject([
    {
      _id: f.message,
      execution_epoch: 2,
      owner_user_id: f.runner,
      delivery_status: "pending",
    },
  ]);
  expect(await renewSource(f, lease.fencing_token)).toMatchObject({
    status: "stale",
  });
  await expect(f.deliver(lease.fencing_token)).rejects.toThrow();

  const destination = await destinationLease(
    f,
    f.targetToken,
    "driver-target",
    targetBoot,
  );
  const target = {
    epoch: 2,
    device: "driver-target",
    boot: targetBoot,
    runtime: "target-runtime",
    revision: 2,
  };
  const first = await deliverOn(f, f.runner, target, destination.fencing_token);
  expect(first).toMatchObject({ state: "claimed" });
  const again = await deliverOn(f, f.runner, target, destination.fencing_token);
  expect(again).toMatchObject({ state: "claimed" });
  expect(again.attemptId).toBe(first.attemptId);
  expect(
    await f.t.run(({ db }) =>
      db
        .query("delivery_attempts")
        .filter((q) => q.eq(q.field("message_id"), f.message))
        .collect(),
    ),
  ).toHaveLength(1);
  await expect(
    deliverOn(f, f.runner, target, "a stale destination token"),
  ).rejects.toThrow();
});

test("a stop proof that does not match the move, lease, boot or runtime is stale", async () => {
  const f = await moveDriverFixture();
  const lease = await sourceLease(f);
  const moveId = await record(f);
  const stale = { status: 200, body: { v: 1, status: "stale" } };
  expect(await stop(f, moveId, "another token")).toEqual(stale);
  expect(await stop(f, moveId, lease.fencing_token, { boot: "x" })).toEqual(
    stale,
  );
  expect(
    await stop(f, moveId, lease.fencing_token, { runtime: "other" }),
  ).toEqual(stale);
  expect(await stop(f, moveId, lease.fencing_token, { run: 2 })).toEqual(stale);
  expect(await stop(f, "another move", lease.fencing_token)).toEqual(stale);
  expect(await stop(f, moveId, lease.fencing_token, {}, f.targetToken)).toEqual(
    stale,
  );
  expect((await stop(f, moveId, lease.fencing_token, {}, null)).status).toBe(
    401,
  );
  expect((await f.readHead())?.device_move?.source_stopped_at).toBeUndefined();
  expect(await f.nextBinding()).toBeNull();
});

test("a source that never proves its stop ends the move by its bound, and the session stays", async () => {
  const f = await moveDriverFixture();
  const lease = await sourceLease(f);
  const moveId = await record(f);
  await f.pulse(MOVE_PROOF_WAIT_MS - 1);
  expect((await f.readHead())?.device_move?.move_id).toBe(moveId);
  await f.pulse(1);
  const head = await f.readHead();
  expect(head?.device_move).toBeUndefined();
  expect(head).toMatchObject({ current_epoch: 1, admission_epoch: 1 });
  expect(await f.nextBinding()).toBeNull();
  expect(await f.queue()).toMatchObject([
    { _id: f.message, execution_epoch: 1, delivery_status: "pending" },
  ]);
  expect(await stop(f, moveId, lease.fencing_token)).toMatchObject({
    body: { status: "stale" },
  });
  expect(await renewSource(f, lease.fencing_token)).toMatchObject({
    status: "stale",
  });
  const fresh = await sourceLease(f, "careful-source-again");
  const delivered = await f.deliver(fresh.fencing_token);
  expect(delivered).toMatchObject({ state: "claimed" });
});

test("the owner cancels a move that waits for its source, and nobody else can", async () => {
  const f = await moveDriverFixture();
  const lease = await sourceLease(f);
  const moveId = await record(f);
  const cancel = (user: Id<"users">) =>
    asUser(f.t, user).mutation(api.edgeRunLease.cancelMove, {
      conversation_id: f.conversation,
      move_id: moveId,
    });
  await expect(cancel(f.runner)).rejects.toThrow("Only the session owner");
  expect(await cancel(f.owner)).toBe(true);
  expect((await f.readHead())?.device_move).toBeUndefined();
  expect(await renewSource(f, lease.fencing_token)).toMatchObject({
    status: "renewed",
  });
  expect(await cancel(f.owner)).toBe(false);
});

test("after a failed destination the session stays parked, and the owner can resume on the old computer", async () => {
  const f = await moveDriverFixture(false);
  const { lease, failed } = await failedMove(f);
  await expect(f.deliver(lease.fencing_token)).rejects.toThrow();
  expect(await f.queue()).toMatchObject([
    { _id: f.message, execution_epoch: 1, delivery_status: "pending" },
  ]);
  const choose = (user: Id<"users">, destination: string) =>
    asUser(f.t, user).mutation(api.edgeRunLease.chooseMoveDestination, {
      ...f.target,
      destination_device_id: destination,
      failed_move: failed,
    });
  await expect(choose(f.runner, machine)).rejects.toThrow(
    "Only the current session owner",
  );
  await f.t.mutation(api.executionBindings.registerExecutionDaemonBoot, {
    api_token: f.bearer,
    owner_device_id: machine,
    daemon_boot_id: boot,
  });
  await choose(f.owner, machine);
  await f.pulse();
  await f.announceReady(machine, f.bearer, 2, boot);
  await f.t.finishAllScheduledFunctions(() => jest.runOnlyPendingTimers());
  const head = await f.readHead();
  expect(head).toMatchObject({ current_epoch: 2, owner_user_id: f.owner });
  expect(head?.device_move).toBeUndefined();
  expect(await f.t.run(({ db }) => db.get(f.conversation))).toMatchObject({
    owner_device_id: machine,
  });
  expect(await f.t.run(({ db }) => db.get(f.binding))).toMatchObject({
    state: "stopped",
  });
  expect(await f.queue()).toMatchObject([
    { _id: f.message, execution_epoch: 2, owner_user_id: f.owner },
  ]);
  await expect(f.deliver(lease.fencing_token)).rejects.toThrow();
});

test("after a failed destination the owner can resume on that destination once it connects", async () => {
  const f = await moveDriverFixture(false);
  const { failed } = await failedMove(f);
  await f.registerTarget();
  await asUser(f.t, f.owner).mutation(api.edgeRunLease.chooseMoveDestination, {
    ...f.target,
    failed_move: failed,
  });
  await f.pulse();
  await f.announceReady();
  await f.t.finishAllScheduledFunctions(() => jest.runOnlyPendingTimers());
  expect(await f.readHead()).toMatchObject({
    current_epoch: 2,
    owner_user_id: f.runner,
  });
  expect(
    (await f.t.run(({ db }) => db.query("daemon_commands").collect())).filter(
      (row) => row.command === "move_files",
    ),
  ).toHaveLength(1);
  expect((await f.nextBinding())?.project_path).toBe(MOVED_PROJECT_PATH);
});

test("the owner cannot choose a destination for a move that has not failed, or whose source never stopped", async () => {
  const f = await moveDriverFixture(false);
  await ownSourceComputer(f);
  await sourceLease(f);
  const moveId = await record(f);
  await expect(
    asUser(f.t, f.owner).mutation(api.edgeRunLease.chooseMoveDestination, {
      ...f.target,
      destination_device_id: machine,
      failed_move: { move_id: moveId, revision: 0 },
    }),
  ).rejects.toThrow("The failed move changed");
});

async function startDelivery(f: Fixture, fencingToken: string) {
  const fence = {
    v: 1 as const,
    session: f.conversation,
    run: 1,
    fencing_token: fencingToken,
    bearer: f.bearer,
  };
  const next = await f.t.mutation(internal.edgeDelivery.next, fence);
  if (next.status !== "permit") throw new Error("Expected a source permit");
  const permit = {
    ...fence,
    delivery_id: next.delivery_id,
    attempt_id: next.attempt_id,
    seq: next.seq,
    intent: next.intent,
    sender: next.sender,
  };
  expect(await f.t.mutation(internal.edgeDelivery.start, permit)).toMatchObject(
    { status: "started" },
  );
  return permit;
}

test("a move waits for a turn in flight: no source signal and no stop until the attempt settles", async () => {
  const f = await moveDriverFixture();
  const lease = await sourceLease(f);
  const permit = await startDelivery(f, lease.fencing_token);
  const moveId = await record(f);
  expect((await sourceWork(f))[0]).not.toHaveProperty("moveSource");
  expect(await stop(f, moveId, lease.fencing_token)).toMatchObject({
    body: { status: "stale" },
  });
  expect(
    await f.t.mutation(internal.edgeDelivery.settle, {
      ...permit,
      outcome: "applied",
    }),
  ).toMatchObject({ status: "recorded" });
  expect(await sourceWork(f)).toMatchObject([{ moveSource: { moveId } }]);
  expect(await stop(f, moveId, lease.fencing_token)).toMatchObject({
    body: { status: "recorded" },
  });
});

test("a turn that does not end before the bound cancels the move, and the session stays", async () => {
  const f = await moveDriverFixture();
  const lease = await sourceLease(f);
  await startDelivery(f, lease.fencing_token);
  const moveId = await record(f);
  await f.pulse(MOVE_PROOF_WAIT_MS);
  const head = await f.readHead();
  expect(head?.device_move).toBeUndefined();
  expect(head).toMatchObject({
    current_epoch: 1,
    admission_epoch: 1,
    active_delivery_state: "delivery-started",
  });
  expect(await stop(f, moveId, lease.fencing_token)).toMatchObject({
    body: { status: "stale" },
  });
});

test("the owner of a session the head no longer names cannot cancel its move", async () => {
  const f = await moveDriverFixture();
  await sourceLease(f);
  const moveId = await record(f);
  await f.t.run(({ db }) => db.patch(f.head, { owner_user_id: f.runner }));
  await expect(
    asUser(f.t, f.owner).mutation(api.edgeRunLease.cancelMove, {
      conversation_id: f.conversation,
      move_id: moveId,
    }),
  ).rejects.toThrow("Only the session owner");
  expect((await f.readHead())?.device_move?.move_id).toBe(moveId);
});

test("the bound never moves admission backward when the head moved on", async () => {
  const f = await moveDriverFixture();
  await sourceLease(f);
  const moveId = await record(f);
  await f.t.run(({ db }) =>
    db.patch(f.head, { current_epoch: 2, admission_epoch: 2 }),
  );
  expect(
    await f.t.mutation(internal.edgeRunLease.expireMoveProof, {
      conversation_id: f.conversation,
      move_id: moveId,
    }),
  ).toBe(false);
  expect(await f.readHead()).toMatchObject({
    admission_epoch: 2,
    device_move: { move_id: moveId },
  });
});

test("a failed normal move cannot be aborted by its source or resumed while it aborts", async () => {
  const f = await moveDriverFixture(false);
  const { failed } = await failedMove(f);
  await expect(
    f.t.mutation(internal.edgeRunLease.abortMove, {
      conversation_id: f.conversation,
      move_id: failed.move_id,
      bearer: f.bearer,
    }),
  ).rejects.toThrow("Only the session owner can choose");
  await f.t.run(async ({ db }) => {
    const head = await db.get(f.head);
    await db.patch(f.head, {
      device_move: { ...head!.device_move!, phase: "aborting" },
    });
  });
  await expect(
    asUser(f.t, f.owner).mutation(api.edgeRunLease.chooseMoveDestination, {
      ...f.target,
      failed_move: failed,
    }),
  ).rejects.toThrow("An aborting move cannot resume");
});

test("the source signal goes only to a device-bound token for a ready binding", async () => {
  const f = await moveDriverFixture();
  await sourceLease(f);
  await record(f);
  const unbound = await f.t.query(api.executionBindings.listExecutionWork, {
    api_token: f.unbound,
    owner_device_id: machine,
    daemon_boot_id: boot,
    protocol_version: 1,
    capabilities,
  });
  expect(unbound).toHaveLength(1);
  expect(unbound[0]).toMatchObject({ conversationId: f.conversation });
  expect(unbound[0]).not.toHaveProperty("moveSource");
  await f.t.run(({ db }) => db.patch(f.binding, { state: "starting" }));
  expect((await sourceWork(f)).some((item: any) => "moveSource" in item)).toBe(
    false,
  );
});

test("a turn longer than the source lease ends normally, then the stop proof moves the session", async () => {
  const f = await moveDriverFixture();
  const lease = await sourceLease(f);
  const permit = await startDelivery(f, lease.fencing_token);
  const moveId = await record(f);
  for (const at of [20_000, 45_000]) {
    jest.setSystemTime(start + at);
    expect(await renewSource(f, lease.fencing_token)).toMatchObject({
      status: "renewed",
    });
  }
  await f.pulse(10_000);
  expect((await f.readHead())?.active_delivery_state).toBe("delivery-started");
  expect(
    await f.t.run(({ db }) => db.query("daemon_commands").collect()),
  ).toEqual([]);
  expect(
    await f.t.mutation(internal.edgeDelivery.settle, {
      ...permit,
      outcome: "applied",
    }),
  ).toMatchObject({ status: "recorded" });
  jest.advanceTimersByTime(1_000);
  expect(await stop(f, moveId, lease.fencing_token)).toMatchObject({
    body: { status: "recorded" },
  });
  await f.pulse();
  await finishMoveFiles(f.t);
  await f.pulse(MOVE_FILES_POLL_MS);
  await f.pulse(MOVE_FILES_POLL_MS);
  await f.announceReady();
  await f.t.finishAllScheduledFunctions(() => jest.runOnlyPendingTimers());
  expect(await f.readHead()).toMatchObject({
    current_epoch: 2,
    owner_user_id: f.runner,
  });
  expect(
    await f.t.run(({ db }) =>
      db.get(permit.attempt_id as Id<"delivery_attempts">),
    ),
  ).toMatchObject({ state: "delivered" });
});

test("the source copies the files before the destination prepares, as a command on the source computer", async () => {
  const f = await moveDriverFixture();
  const lease = await sourceLease(f);
  const moveId = await record(f);
  await stop(f, moveId, lease.fencing_token);
  await f.pulse();
  const commands = await f.t.run(({ db }) =>
    db.query("daemon_commands").collect(),
  );
  const copy = commands.filter((row) => row.command === "move_files");
  expect(copy).toHaveLength(1);
  expect(copy[0]).toMatchObject({
    user_id: f.owner,
    target_device_id: machine,
  });
  expect(JSON.parse(copy[0]!.args!)).toEqual({
    conversation_id: f.conversation,
    move_id: moveId,
    project_path: "/fixture",
    to_device_id: "driver-target",
  });
  await f.pulse(MOVE_FILES_POLL_MS * 3);
  expect(
    (await f.t.run(({ db }) => db.query("daemon_commands").collect())).filter(
      (row) => row.command === "move_files",
    ),
  ).toHaveLength(1);
  expect(await f.nextBinding()).toBeNull();
  expect((await f.readHead())?.device_move?.driver?.retries).toBe(0);
});

test("a copy that fails parks the session, and the owner can resume on the old computer without a copy", async () => {
  const f = await moveDriverFixture();
  const { failed } = await failedMove(f, { error: "rsync: connection closed" });
  const head = await f.readHead();
  expect(head?.device_move?.driver?.last_error).toBe(
    "The files could not move: rsync: connection closed",
  );
  expect(await f.nextBinding()).toBeNull();
  await f.t.mutation(api.executionBindings.registerExecutionDaemonBoot, {
    api_token: f.bearer,
    owner_device_id: machine,
    daemon_boot_id: boot,
  });
  await asUser(f.t, f.owner).mutation(api.edgeRunLease.chooseMoveDestination, {
    ...f.target,
    destination_device_id: machine,
    failed_move: failed,
  });
  await f.pulse();
  expect((await f.nextBinding())?.project_path).toBe("/fixture");
});

test("resuming after a failed copy copies again", async () => {
  const f = await moveDriverFixture();
  const { failed } = await failedMove(f, { error: "rsync: connection closed" });
  await asUser(f.t, f.owner).mutation(api.edgeRunLease.chooseMoveDestination, {
    ...f.target,
    failed_move: failed,
  });
  await f.pulse();
  const copies = (
    await f.t.run(({ db }) => db.query("daemon_commands").collect())
  ).filter((row) => row.command === "move_files");
  expect(copies).toHaveLength(2);
  await finishMoveFiles(f.t);
  await f.pulse(MOVE_FILES_POLL_MS);
  await f.pulse(MOVE_FILES_POLL_MS);
  await f.announceReady();
  await f.t.finishAllScheduledFunctions(() => jest.runOnlyPendingTimers());
  expect(await f.readHead()).toMatchObject({ current_epoch: 2 });
});

test("a copy that never finishes fails the move at its bound", async () => {
  const f = await moveDriverFixture();
  const lease = await sourceLease(f);
  const moveId = await record(f);
  await stop(f, moveId, lease.fencing_token);
  await f.pulse();
  await f.pulse(MOVE_FILES_POLL_MS);
  expect((await f.readHead())?.device_move?.driver?.step).toBe("prepare");
  jest.advanceTimersByTime(MOVE_FILES_MAX_MS);
  await f.pulse(MOVE_FILES_POLL_MS);
  expect((await f.readHead())?.device_move?.driver).toMatchObject({
    step: "failed",
    last_error: "The files did not finish moving",
  });
  expect(Date.now()).toBeGreaterThanOrEqual(start + MOVE_FILES_MAX_MS);
});

test("a source that reports no destination folder fails the copy", async () => {
  const f = await moveDriverFixture();
  await failedMove(f, { remotePath: "relative/path" });
  expect((await f.readHead())?.device_move?.driver?.last_error).toBe(
    "The files could not move: the source reported no destination folder",
  );
});

test("a destination cannot prepare a normal move before the files moved", async () => {
  const f = await moveDriverFixture();
  const lease = await sourceLease(f);
  const moveId = await record(f);
  await stop(f, moveId, lease.fencing_token);
  await expect(
    f.t.mutation(internal.edgeRunLease.prepareMove, {
      conversation_id: f.conversation,
      move_id: moveId,
      bearer: f.targetToken,
      daemon_boot_id: targetBoot,
    }),
  ).rejects.toThrow("files have not moved");
});

test("choosing another computer after a failed move copies the files there", async () => {
  const f = await moveDriverFixture(false);
  const { failed } = await failedMove(f);
  await f.t.run(async ({ db }) => {
    await fixtureRows(db, "careful third computer").device(f.owner, {
      device_id: "third-computer",
      label: "Desk",
      last_seen: start,
    });
  });
  await asUser(f.t, f.owner).mutation(api.edgeRunLease.chooseMoveDestination, {
    ...f.target,
    destination_device_id: "third-computer",
    failed_move: failed,
  });
  expect((await f.readHead())?.device_move?.files).toBeUndefined();
  await f.pulse();
  const copies = (
    await f.t.run(({ db }) => db.query("daemon_commands").collect())
  ).filter((row) => row.command === "move_files");
  expect(copies.map((row) => JSON.parse(row.args!).to_device_id)).toEqual([
    "driver-target",
    "third-computer",
  ]);
});

test("the owner's move records a normal move that then runs through to the destination", async () => {
  const f = await moveDriverFixture();
  const lease = await sourceLease(f);
  const moveId = await f.t.run((ctx) =>
    recordOwnerDeviceMove(
      ctx,
      f.owner,
      f.conversation,
      "driver-target",
      Date.now(),
    ),
  );
  expect((await f.readHead())?.device_move).toMatchObject({
    move_id: moveId,
    destination_device_id: "driver-target",
    destination_runner_id: f.runner,
  });
  expect(await stop(f, moveId, lease.fencing_token)).toMatchObject({
    body: { status: "recorded" },
  });
  await f.pulse();
  await finishMoveFiles(f.t);
  await f.pulse(MOVE_FILES_POLL_MS);
  await f.pulse(MOVE_FILES_POLL_MS);
  await f.announceReady();
  await f.t.finishAllScheduledFunctions(() => jest.runOnlyPendingTimers());
  expect(await f.readHead()).toMatchObject({
    current_epoch: 2,
    owner_user_id: f.runner,
  });
});

test("the owner's move refuses another person, the device it is on, and an unknown device", async () => {
  const f = await moveDriverFixture();
  const move = (user: Id<"users">, device: string) =>
    f.t.run((ctx) =>
      recordOwnerDeviceMove(ctx, user, f.conversation, device, Date.now()),
    );
  await expect(move(f.runner, "driver-target")).rejects.toThrow(
    "Only the session owner",
  );
  await expect(move(f.owner, machine)).rejects.toThrow(
    "already on that device",
  );
  await expect(move(f.owner, "nowhere")).rejects.toThrow(
    "Choose one of your devices",
  );
  expect((await f.readHead())?.device_move).toBeUndefined();
});
