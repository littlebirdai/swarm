import { registerFixtureBoot } from "../test-helpers/execution-boot.testkit";
import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { scheduledJobs } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import {
  boot,
  leaseMs,
  machine,
  setupRunLease,
  start,
} from "../test-helpers/run-lease.testkit";
import { api, internal } from "./_generated/api";
import { MOVE_PROOF_WAIT_MS } from "./lib/edge/device-move-proof.rules";
const expires = internal.edgeRunLease.expireMove;
const replacementBoot = "replacement-source";

beforeEach(() => {
  jest.useFakeTimers({ now: start });
});

afterEach(() => {
  jest.useRealTimers();
});

async function fixture() {
  const f = await setupRunLease();
  await f.t.run(({ db }) =>
    fixtureRows(db, "settlement destination").device(f.owner, {
      device_id: "destination",
      last_seen: start,
    }),
  );
  const lease = await f.claim("source");
  if (lease.status !== "granted") throw new Error("Expected a source lease");
  const run = {
    v: 1,
    session: f.conversation,
    run: 1,
    bearer: f.bearer,
    fencing_token: lease.fencing_token,
  } as const;
  const next = await f.t.mutation(internal.edgeDelivery.next, run);
  if (next.status !== "permit") throw new Error("Expected a source permit");
  const permit = {
    ...run,
    attempt_id: next.attempt_id,
    seq: next.seq,
    delivery_id: next.delivery_id,
    intent: next.intent,
    sender: next.sender,
  };
  expect(await f.t.mutation(internal.edgeDelivery.start, permit)).toMatchObject(
    {
      status: "started",
    },
  );
  const record = () =>
    f.t.mutation(internal.edgeRunLease.recordMove, {
      conversation_id: f.conversation,
      expected_source_epoch: 1,
      destination_device_id: "destination",
      destination_runner_id: f.owner,
    });
  const read = () => f.t.run(({ db }) => db.get(f.head));
  const expire = () =>
    f.t.mutation(expires, { head_id: f.head, source_epoch: 1 });
  const settle = () =>
    f.t.mutation(internal.edgeDelivery.settle, {
      ...permit,
      outcome: "applied",
    });
  const confirm = async (
    proof: "stop" | "replacement boot",
    moveId: string,
  ) => {
    const address = {
      conversation_id: f.conversation,
      bearer: f.bearer,
      move_id: moveId,
    };
    if (proof === "stop") {
      await f.t.mutation(internal.edgeRunLease.confirmMoveSourceStop, {
        ...address,
        run: 1,
        daemon_boot_id: boot,
        runtime_id: "runtime",
        fencing_token: lease.fencing_token,
      });
      return;
    }
    await registerFixtureBoot(f.t, {
      api_token: f.bearer,
      owner_device_id: machine,
      daemon_boot_id: replacementBoot,
    });
    await f.t.mutation(internal.edgeRunLease.confirmMoveSourceReplacementBoot, {
      ...address,
      daemon_boot_id: replacementBoot,
    });
  };
  return { ...f, lease, record, read, expire, settle, confirm };
}

const renew = (f: Awaited<ReturnType<typeof fixture>>) =>
  f.t.mutation(
    internal.edgeRunLease.renew,
    f.requestFence(f.lease.fencing_token),
  );

test("a normal move lets the source renew and settle a turn longer than its lease", async () => {
  const f = await fixture();
  jest.setSystemTime(start + 5_000);
  await f.record();
  const deadline = start + 5_000 + MOVE_PROOF_WAIT_MS;
  expect((await f.read())?.device_move?.settlement_deadline).toBe(deadline);
  expect(await scheduledJobs(f.t, expires)).toEqual([]);
  for (const at of [20_000, 45_000, 70_000]) {
    jest.setSystemTime(start + at);
    expect(await renew(f)).toMatchObject({ status: "renewed" });
  }
  jest.setSystemTime(start + leaseMs + 1);
  await f.expire();
  expect((await f.read())?.active_delivery_state).toBe("delivery-started");
  jest.setSystemTime(start + 90_000);
  expect(await f.settle()).toMatchObject({ status: "recorded" });
});

test("after its proof bound the source can neither renew nor settle, and the attempt is left as it was", async () => {
  const f = await fixture();
  const moveId = await f.record();
  for (let at = 20_000; at < MOVE_PROOF_WAIT_MS; at += 20_000) {
    jest.setSystemTime(start + at);
    expect(await renew(f)).toMatchObject({ status: "renewed" });
  }
  jest.setSystemTime(start + MOVE_PROOF_WAIT_MS);
  expect(await renew(f)).toMatchObject({ status: "stale" });
  expect(await f.settle()).toMatchObject({ status: "stale" });
  await f.expire();
  expect((await f.read())?.active_delivery_state).toBe("delivery-started");
  expect(
    await f.t.mutation(internal.edgeRunLease.expireMoveProof, {
      conversation_id: f.conversation,
      move_id: moveId,
    }),
  ).toBe(true);
  expect(await f.read()).toMatchObject({
    active_delivery_state: "delivery-started",
  });
  expect((await f.read())?.device_move).toBeUndefined();
});

test.each(["released", "expired", "missing"] as const)(
  "a move recorded when the source lease is %s gives no window and leaves the attempt alone",
  async (state) => {
    const f = await fixture();
    if (state === "released") {
      jest.setSystemTime(start + 5_000);
      expect(
        await f.t.mutation(
          internal.edgeRunLease.release,
          f.requestFence(f.lease.fencing_token),
        ),
      ).toMatchObject({ status: "released" });
    } else if (state === "expired") {
      jest.setSystemTime(start + leaseMs + 1);
    } else {
      await f.t.run(async ({ db }) => {
        const lease = await db.query("run_leases").unique();
        if (!lease) throw new Error("Expected a stored lease");
        await db.delete(lease._id);
      });
    }
    await f.record();
    expect(await f.read()).toMatchObject({
      device_move: { settlement_deadline: Date.now() },
      active_delivery_state: "delivery-started",
    });
    expect(await f.settle()).toMatchObject({ status: "stale" });
    expect(await scheduledJobs(f.t, expires)).toEqual([]);
  },
);

test("a stop proof is refused while the recorded attempt is still in delivery", async () => {
  const f = await fixture();
  const moveId = await f.record();
  jest.setSystemTime(start + 4_000);
  await expect(f.confirm("stop", moveId)).rejects.toThrow(
    "must finish its turn",
  );
  expect(await f.read()).toMatchObject({
    device_move: { settlement_deadline: start + MOVE_PROOF_WAIT_MS },
    active_delivery_state: "delivery-started",
  });
  expect(await f.settle()).toMatchObject({ status: "recorded" });
});

test("a confirmed replacement boot shortens the deadline and closes settlement", async () => {
  const f = await fixture();
  const moveId = await f.record();
  const closedAt = start + 4_000;
  jest.setSystemTime(closedAt);
  await f.confirm("replacement boot", moveId);
  expect(await f.read()).toMatchObject({
    device_move: { settlement_deadline: closedAt },
    active_delivery_state: "ambiguous",
  });
  jest.setSystemTime(closedAt - 1);
  expect(await f.settle()).toMatchObject({ status: "stale" });
});

test("a replacement boot after the source renewed past its first lease still puts the attempt in doubt", async () => {
  const f = await fixture();
  const moveId = await f.record();
  jest.setSystemTime(start + 20_000);
  expect(await renew(f)).toMatchObject({ status: "renewed" });
  const confirmedAt = start + leaseMs + 10_000;
  jest.setSystemTime(confirmedAt);
  await f.confirm("replacement boot", moveId);
  expect(await f.read()).toMatchObject({
    device_move: {
      settlement_deadline: confirmedAt,
      source_replacement_boot_id: replacementBoot,
    },
    active_delivery_state: "ambiguous",
  });
});

test("a stale epoch stop cannot shorten the settlement window", async () => {
  const f = await fixture();
  const moveId = await f.record();
  await f.t.run(({ db }) => db.patch(f.head, { current_epoch: 2 }));
  const head = await f.read();
  jest.setSystemTime(start + 4_000);
  await expect(f.confirm("stop", moveId)).rejects.toThrow(
    "The move record is missing or has changed",
  );
  expect(await f.read()).toEqual(head);
});
