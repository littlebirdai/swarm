import { registerFixtureBoot } from "../test-helpers/execution-boot.testkit";
import { workerHealthFields } from "@codecast/machines/worker-health";
import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { MOVE_FILES_COMMAND_TTL_MS } from "@codecast/daemon/daemonCommands";
import { presentToken } from "@platform/auth/tokenFormat";
import { fixtureRows } from "../test-helpers/rows.testkit";
import {
  device,
  moveDriverFixture,
  targetBoot,
} from "../test-helpers/move-driver.testkit";
import { boot, machine, start } from "../test-helpers/run-lease.testkit";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { MOVE_FILES_POLL_MS } from "./lib/edge/device-move-files.state";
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

async function copying(f: Fixture, seen?: () => Promise<void>) {
  const lease = await f.claim("lifetime-source");
  if (lease.status !== "granted") throw new Error("Expected a source lease");
  const moveId = await f.t.mutation(internal.edgeRunLease.recordMove, {
    ...f.target,
    destination_runner_id: f.runner,
  });
  await seen?.();
  await f.t.mutation(internal.edgeRunLease.confirmMoveSourceStop, {
    conversation_id: f.conversation,
    bearer: f.bearer,
    move_id: moveId,
    run: 1,
    daemon_boot_id: boot,
    runtime_id: "runtime",
    fencing_token: lease.fencing_token,
  });
  await seen?.();
  await f.pulse();
  await seen?.();
  const command = await f.t.run(async ({ db }) =>
    (await db.query("daemon_commands").collect()).find(
      (row) => row.command === "move_files",
    ),
  );
  if (!command) throw new Error("Expected a copy command");
  return command._id;
}

function heartbeat(f: Fixture) {
  return f.t.mutation(api.users.daemonHeartbeat, {
    ...workerHealthFields(),
    api_token: f.bearer,
    version: "1.0.0",
    platform: "darwin",
    pid: 1,
    device_id: machine,
    boot_id: boot,
  });
}

const read = (f: Fixture, id: Id<"daemon_commands">) =>
  f.t.run(({ db }) => db.get(id));

test("a copy outlives the five minute command lifetime and its claim, then closes at its own bound", async () => {
  const f = await moveDriverFixture();
  const command = await copying(f);
  const claim = (boot_id: string) =>
    f.t.mutation(api.users.claimDaemonCommand, {
      api_token: f.bearer,
      command_id: command,
      boot_id,
      device_id: machine,
    });
  expect(await claim("first-daemon")).toMatchObject({ claimed: true });
  const pending = (boot_id: string) =>
    f.t.query(api.users.getMyPendingCommands, {
      api_token: f.bearer,
      device_id: machine,
      boot_id,
    });
  for (const minutes of [3, 6, 12, 29]) {
    jest.setSystemTime(start + minutes * 60_000);
    await heartbeat(f);
    expect((await read(f, command))?.executed_at).toBeUndefined();
    expect(await claim("second-daemon")).toMatchObject({ claimed: false });
    expect(
      (await pending("second-daemon")).map(({ command }) => command),
    ).not.toContain("move_files");
    expect(
      (await pending("first-daemon")).map(({ command }) => command),
    ).toContain("move_files");
    await f.pulse(MOVE_FILES_POLL_MS);
    expect(await f.next()).toMatchObject([{ status: "transferring" }]);
  }
  jest.setSystemTime(start + MOVE_FILES_COMMAND_TTL_MS + 1);
  await heartbeat(f);
  expect(await read(f, command)).toMatchObject({ error: "expired_ttl" });
  await f.pulse(MOVE_FILES_POLL_MS);
  expect((await f.readHead())?.device_move?.driver).toMatchObject({
    step: "failed",
    last_error: "The files did not finish moving",
  });
  await f.t.mutation(api.users.reportCommandResult, {
    api_token: f.bearer,
    command_id: command,
    result: JSON.stringify({ remote_path: "/late/copy" }),
    boot_id: "first-daemon",
  });
  const closed = await read(f, command);
  expect(closed?.error).toBe("expired_ttl");
  expect(closed?.result).toBeUndefined();
  expect(
    (await f.readHead())?.device_move?.files?.project_path,
  ).toBeUndefined();
});

test("a move whose source stopped cannot be forced, so the destination never starts during the copy", async () => {
  const f = await moveDriverFixture();
  await copying(f);
  await expect(f.force()).rejects.toThrow("cannot be forced");
  await f.pulse(MOVE_FILES_POLL_MS);
  expect(await f.nextBinding()).toBeNull();
  expect(await f.next()).toMatchObject([{ status: "transferring" }]);
});

test("a forced move with a copy keeps waiting for it, and uses the copied folder once it is there", async () => {
  const f = await moveDriverFixture();
  await copying(f);
  const head = await f.readHead();
  const forced = { by_user_id: f.owner, at: Date.now() };
  await f.t.run(({ db }) =>
    db.patch(head!._id, { device_move: { ...head!.device_move!, forced } }),
  );
  await f.pulse(MOVE_FILES_POLL_MS);
  expect(await f.nextBinding()).toBeNull();
  await finishMoveFiles(f.t);
  await f.pulse(MOVE_FILES_POLL_MS);
  await f.pulse(MOVE_FILES_POLL_MS);
  expect((await f.nextBinding())?.project_path).toBe(MOVED_PROJECT_PATH);
});

test("the move status only moves forward through the turn, the copy, the hand-off and the start, also on a retry", async () => {
  const f = await moveDriverFixture();
  const statuses: string[] = [];
  const seen = async () => {
    const status = (await f.next())[0]?.status ?? "none";
    if (statuses.at(-1) !== status) statuses.push(status);
  };
  await copying(f, seen);
  await finishMoveFiles(f.t, { error: "rsync: connection closed" });
  await f.pulse(MOVE_FILES_POLL_MS);
  await seen();
  const failed = (await f.readHead())!.device_move!;
  await f.ownerClient.mutation(api.edgeRunLease.chooseMoveDestination, {
    ...f.target,
    failed_move: {
      move_id: failed.move_id!,
      revision: failed.driver!.revision,
    },
  });
  await seen();
  await f.pulse();
  await seen();
  await finishMoveFiles(f.t);
  for (let step = 0; step < 3; step++) {
    await f.pulse(MOVE_FILES_POLL_MS);
    await seen();
  }
  await f.announceReady();
  for (let step = 0; step < 4; step++) {
    await f.pulse(MOVE_FILES_POLL_MS);
    await seen();
  }
  expect(await f.next(f.runner)).toMatchObject([
    { status: "done", progress: null },
  ]);
  expect(statuses).toEqual([
    "waiting_idle",
    "transferring",
    "failed",
    "transferring",
    "switching",
    "resuming",
    "none",
  ]);
});

test("a source that dies after its stop proof does not trap the session: the owner forces the failed move to another computer", async () => {
  const f = await moveDriverFixture();
  const backup = "backup-computer";
  const backupToken = presentToken("move-backup-token", backup);
  await f.t.run(async ({ db }) => {
    const rows = fixtureRows(db, "dead source backup");
    await rows.device(f.owner, { device_id: backup, label: "Backup" });
    const token = await rows.token(f.owner, "move-backup-token");
    await db.patch(token, { device_id: backup });
  });
  await registerFixtureBoot(f.t, {
    api_token: backupToken,
    owner_device_id: backup,
    daemon_boot_id: targetBoot,
  });
  await copying(f);
  expect(await f.next()).toMatchObject([{ destinations: [] }]);
  jest.setSystemTime(start + MOVE_FILES_COMMAND_TTL_MS + 1);
  await f.pulse(MOVE_FILES_POLL_MS);
  const [failed] = await f.next();
  expect(failed).toMatchObject({
    status: "failed",
    progress: "failed",
    requestedDestination: "Studio",
    failure: "The files did not finish moving",
    destinations: expect.arrayContaining([{ id: backup, label: "Backup" }]),
  });
  await expect(f.force(backup)).rejects.toThrow();
  await f.force(backup, failed!.failedMove);
  expect((await f.readHead())?.device_move).toMatchObject({
    forced: { by_user_id: f.owner },
    destination_device_id: backup,
  });
  expect((await f.readHead())?.device_move?.files).toBeUndefined();
  await f.pulse();
  await f.announceReady(backup, backupToken, 2);
  await f.t.finishAllScheduledFunctions(() => jest.runOnlyPendingTimers());
  expect(await f.readHead()).toMatchObject({
    current_epoch: 2,
    last_device_move: { destination_device_id: backup, forced: true },
  });
  expect(
    (await f.t.run(({ db }) => db.query("daemon_commands").collect())).filter(
      (row) => row.command === "move_files",
    ),
  ).toHaveLength(1);
});

test("forcing a failed copy to the same computer drops the unfinished copy and starts there", async () => {
  const f = await moveDriverFixture();
  await copying(f);
  jest.setSystemTime(start + MOVE_FILES_COMMAND_TTL_MS + 1);
  await f.pulse(MOVE_FILES_POLL_MS);
  const [failed] = await f.next();
  await f.force(device, failed!.failedMove);
  expect((await f.readHead())?.device_move?.files).toBeUndefined();
  await f.pulse();
  expect((await f.nextBinding())?.project_path).toBe("/fixture");
  await f.announceReady();
  await f.t.finishAllScheduledFunctions(() => jest.runOnlyPendingTimers());
  expect((await f.readHead())?.current_epoch).toBe(2);
});

test("only the daemon that holds the copy's claim can report its result", async () => {
  const f = await moveDriverFixture();
  const command = await copying(f);
  await f.t.mutation(api.users.claimDaemonCommand, {
    api_token: f.bearer,
    command_id: command,
    boot_id: "first-daemon",
    device_id: machine,
  });
  const report = (
    boot_id?: string,
    remote_path = MOVED_PROJECT_PATH,
    api_token = f.bearer,
  ) =>
    f.t.mutation(api.users.reportCommandResult, {
      api_token,
      command_id: command,
      result: JSON.stringify({ remote_path }),
      boot_id,
    });
  await report("second-daemon");
  await report();
  await report("first-daemon", MOVED_PROJECT_PATH, f.wrongDevice);
  await report("first-daemon", MOVED_PROJECT_PATH, f.unbound);
  expect((await read(f, command))?.executed_at).toBeUndefined();
  await report("first-daemon");
  const accepted = await read(f, command);
  expect(accepted).toMatchObject({
    result: JSON.stringify({ remote_path: MOVED_PROJECT_PATH }),
  });
  await report("first-daemon", "/second/answer");
  expect(await read(f, command)).toEqual(accepted);
});

test("a copy can be claimed only from the device it was sent to, and only once", async () => {
  const f = await moveDriverFixture();
  const command = await copying(f);
  const claim = (api_token: string, boot_id: string) =>
    f.t.mutation(api.users.claimDaemonCommand, {
      api_token,
      command_id: command,
      boot_id,
      device_id: machine,
    });
  expect(await claim(f.wrongDevice, "other-device")).toMatchObject({
    claimed: false,
  });
  expect(await claim(f.unbound, "unbound")).toMatchObject({ claimed: false });
  jest.setSystemTime(start + 10 * 60_000);
  const created = (await read(f, command))!._creationTime;
  expect(await claim(f.bearer, "first-daemon")).toEqual({
    claimed: true,
    token: expect.any(Number),
    remaining_ms: created + MOVE_FILES_COMMAND_TTL_MS - Date.now(),
  });
  expect(await claim(f.bearer, "second-daemon")).toMatchObject({
    claimed: false,
    reason: "held_by_other",
  });
  const claims = await f.t.run(({ db }) =>
    db
      .query("claims")
      .withIndex("by_command_scope", (q) => q.eq("command_id", command))
      .collect(),
  );
  expect(claims).toMatchObject([{ scope: "global", daemon: "first-daemon" }]);
});

test("choosing the same computer again keeps a folder that was already copied", async () => {
  const f = await moveDriverFixture();
  await copying(f);
  await finishMoveFiles(f.t);
  await f.pulse(MOVE_FILES_POLL_MS);
  await f.pulse(MOVE_FILES_POLL_MS);
  expect((await f.nextBinding())?.project_path).toBe(MOVED_PROJECT_PATH);
  await f.registerTarget("restarted-target");
  const head = await f.readHead();
  const move = head!.device_move!;
  const driver = { ...move.driver!, step: "failed" as const };
  await f.t.run(({ db }) =>
    db.patch(head!._id, { device_move: { ...move, driver } }),
  );
  await f.ownerClient.mutation(api.edgeRunLease.chooseMoveDestination, {
    ...f.target,
    failed_move: { move_id: move.move_id!, revision: driver.revision },
  });
  expect((await f.readHead())?.device_move?.files?.project_path).toBe(
    MOVED_PROJECT_PATH,
  );
});

test("a copy stopped by a daemon restart fails the move, and the owner can try again", async () => {
  const f = await moveDriverFixture();
  const command = await copying(f);
  await f.t.mutation(api.users.claimDaemonCommand, {
    api_token: f.bearer,
    command_id: command,
    boot_id: "first-daemon",
    device_id: machine,
  });
  await f.t.mutation(api.users.reportCommandResult, {
    api_token: f.bearer,
    command_id: command,
    error: "the copy stopped because the daemon restarted",
    boot_id: "first-daemon",
  });
  await f.pulse(MOVE_FILES_POLL_MS);
  const head = await f.readHead();
  expect(head?.device_move?.driver).toMatchObject({
    step: "failed",
    last_error:
      "The files could not move: the copy stopped because the daemon restarted",
  });
  const [option] = await f.next();
  expect(option).toMatchObject({
    status: "failed",
    failedMove: {
      move_id: head!.device_move!.move_id,
      revision: head!.device_move!.driver!.revision,
    },
  });
  await f.ownerClient.mutation(api.edgeRunLease.chooseMoveDestination, {
    ...f.target,
    failed_move: option!.failedMove!,
  });
  await f.pulse();
  expect(
    (await f.t.run(({ db }) => db.query("daemon_commands").collect())).filter(
      (row) => row.command === "move_files",
    ),
  ).toHaveLength(2);
});
