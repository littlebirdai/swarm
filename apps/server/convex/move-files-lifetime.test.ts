import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { MOVE_FILES_COMMAND_TTL_MS } from "@codecast/daemon/daemonCommands";
import { moveDriverFixture } from "../test-helpers/move-driver.testkit";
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
  for (let step = 0; step < 6; step++) {
    await f.pulse(MOVE_FILES_POLL_MS);
    await seen();
  }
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
