import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { scheduledJobs } from "../test-helpers/database.testkit";
import { device, moveDriverFixture } from "../test-helpers/move-driver.testkit";
import { start } from "../test-helpers/run-lease.testkit";
import { internal } from "./_generated/api";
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
