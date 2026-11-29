import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { asUser, scheduledJobs } from "../test-helpers/database.testkit";
import { device, moveDriverFixture } from "../test-helpers/move-driver.testkit";
import { start } from "../test-helpers/run-lease.testkit";
import { api, internal } from "./_generated/api";
import { recordOwnerDeviceMove } from "./lib/edge/device-move-entry.state";

beforeEach(() => {
  jest.useFakeTimers({ now: start });
});
afterEach(() => {
  jest.useRealTimers();
});

type Fixture = Awaited<ReturnType<typeof moveDriverFixture>>;
type Move = NonNullable<
  NonNullable<Awaited<ReturnType<Fixture["readHead"]>>>["device_move"]
>;

const ownerMove = (f: Fixture, destination = device) =>
  f.t.run((ctx) =>
    recordOwnerDeviceMove(
      ctx,
      f.owner,
      f.conversation,
      destination,
      Date.now(),
    ),
  );

async function changeMove(f: Fixture, change: (move: Move) => Move) {
  const head = await f.readHead();
  await f.t.run(({ db }) =>
    db.patch(head!._id, { device_move: change(head!.device_move!) }),
  );
}

test("a replay of the owner's move returns the waiting move and schedules nothing new", async () => {
  const f = await moveDriverFixture();
  const moveId = await ownerMove(f);
  expect(await ownerMove(f)).toBe(moveId);
  expect(
    await scheduledJobs(f.t, internal.edgeRunLease.expireMoveProof),
  ).toHaveLength(1);
});

test.each([
  [
    "a failed move",
    (move: Move): Move => ({
      ...move,
      driver: { revision: 1, step: "failed", retries: 0, moved: 0 },
    }),
    "choose a computer",
  ],
  [
    "a cancelling move",
    (move: Move): Move => ({ ...move, phase: "aborting" }),
    "still being cancelled",
  ],
  [
    "a forced move",
    (move: Move): Move => ({
      ...move,
      forced: { by_user_id: move.destination_runner_id, at: start },
    }),
    "already moving",
  ],
] as const)(
  "the owner's move does not answer for %s",
  async (_name, change, refusal) => {
    const f = await moveDriverFixture();
    const moveId = await ownerMove(f);
    await changeMove(f, change);
    const before = await f.readHead();
    await expect(ownerMove(f)).rejects.toThrow(refusal);
    expect(await f.readHead()).toEqual(before);
    expect(before?.device_move?.move_id).toBe(moveId);
  },
);

test("the owner's move refuses a session held for safety review and a device ID that is not canonical", async () => {
  const f = await moveDriverFixture();
  await expect(ownerMove(f, ` ${device}`)).rejects.toThrow("canonical");
  await f.t.run(({ db }) =>
    db.patch(f.conversation, { pending_api_error_kind: "safety" }),
  );
  await expect(ownerMove(f)).rejects.toThrow("safety review");
  expect((await f.readHead())?.device_move).toBeUndefined();
});

const entries: Array<
  [string, (f: Fixture, request: string) => Promise<unknown>]
> = [
  [
    "moveToRemote",
    (f, request) =>
      f.ownerClient.mutation(api.devices.moveToRemote, {
        conversation_id: f.conversation,
        to_device_id: device,
        request_id: request,
      }),
  ],
  [
    "runHere",
    (f, request) =>
      f.ownerClient.mutation(api.sessionMigrations.runHere, {
        conversation_id: f.conversation,
        device_id: device,
        request_id: request,
      }),
  ],
  [
    "the dispatched move",
    (f, request) =>
      f.ownerClient.mutation(api.dispatch.dispatch, {
        action: "moveSessionToDevice",
        args: [request, f.conversation, device, false],
      }),
  ],
];

test.each(entries)(
  "%s records a careful move of a fenced session and queues no legacy transfer",
  async (_name, move) => {
    const f = await moveDriverFixture();
    const first = await move(f, "request-1");
    const moveId = (await f.readHead())?.device_move?.move_id;
    expect(moveId).toBeString();
    expect(JSON.stringify(first)).toContain(moveId!);
    expect(await f.readHead()).toMatchObject({
      current_epoch: 1,
      owner_user_id: f.owner,
      device_move: {
        destination_device_id: device,
        destination_runner_id: f.runner,
        source_epoch: 1,
      },
    });
    await move(f, "request-1");
    expect((await f.readHead())?.device_move?.move_id).toBe(moveId);
    expect(
      await f.t.run(({ db }) => db.query("daemon_commands").collect()),
    ).toEqual([]);
  },
);

test.each(entries)(
  "%s refuses a person who does not own the fenced session",
  async (_name, move) => {
    const f = await moveDriverFixture();
    const outsider = asUser(f.t, f.runner);
    await expect(
      move({ ...f, ownerClient: outsider }, "request-2"),
    ).rejects.toThrow();
    expect((await f.readHead())?.device_move).toBeUndefined();
  },
);

test("the move screen reports a waiting normal move and its finished receipt", async () => {
  const f = await moveDriverFixture();
  const options = () =>
    f.ownerClient.query(api.edgeRunLease.forcedMoveOptions, {
      conversation_id: f.conversation,
    });
  await entries[0]![1](f, "request-3");
  const moveId = (await f.readHead())?.device_move?.move_id;
  expect(await options()).toMatchObject([
    {
      progress: null,
      status: "waiting_idle",
      moveId,
      requestedDestination: "Studio",
      requestedDeviceId: device,
    },
  ]);
  const head = await f.readHead();
  await f.t.run(({ db }) =>
    db.patch(head!._id, {
      device_move: undefined,
      last_device_move: {
        move_id: moveId!,
        source_runner_id: f.owner,
        forced: false,
        destination_device_id: device,
        destination_runner_id: f.runner,
        epoch: 1,
        moved: 0,
        activated_at: Date.now(),
      },
    }),
  );
  expect(await options()).toMatchObject([
    {
      progress: null,
      status: "done",
      moveId,
      requestedDestination: "Studio",
      requestedDeviceId: device,
      doneAt: Date.now(),
      doneUntil: Date.now() + 30_000,
    },
  ]);
});

test("the move screen offers only the forced moves the server accepts", async () => {
  const f = await moveDriverFixture();
  const options = () =>
    f.ownerClient.query(api.edgeRunLease.forcedMoveOptions, {
      conversation_id: f.conversation,
    });
  const moveId = await ownerMove(f);
  expect((await options())[0]?.destinations.map(({ id }) => id)).toEqual([
    device,
  ]);
  await changeMove(f, (move) => ({
    ...move,
    source_stopped_at: Date.now(),
    driver: { revision: 1, step: "prepare", retries: 0, moved: 0 },
  }));
  expect(await options()).toMatchObject([{ destinations: [] }]);
  await expect(f.force()).rejects.toThrow("cannot be forced");
  await changeMove(f, (move) => ({
    ...move,
    driver: { revision: 1, step: "failed", retries: 0, moved: 0 },
  }));
  expect(await options()).toMatchObject([
    {
      status: "failed",
      destinations: [{ id: device }],
      failedMove: { move_id: moveId, revision: 1 },
    },
  ]);
  await expect(f.force()).rejects.toThrow("cannot be forced");
  expect(await f.force(device, { move_id: moveId, revision: 1 })).toBe(moveId);
});

test("a replay of a recorded move refuses one that is being cancelled", async () => {
  const f = await moveDriverFixture();
  await ownerMove(f);
  await changeMove(f, (move) => ({ ...move, phase: "aborting" }));
  await expect(
    f.t.mutation(internal.edgeRunLease.recordMove, {
      ...f.target,
      destination_runner_id: f.runner,
    }),
  ).rejects.toThrow("An aborting move cannot resume");
});
