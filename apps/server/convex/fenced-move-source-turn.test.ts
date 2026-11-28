import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { boot, machine, start } from "../test-helpers/run-lease.testkit";
import { moveActivationFixture as fixture } from "../test-helpers/move-activation.testkit";
import { internal } from "./_generated/api";

beforeEach(() => {
  jest.useFakeTimers({ now: start });
});

afterEach(() => {
  jest.useRealTimers();
});

test("a move waits for the source's turn: the stop proof is refused until the started attempt settles, then the move activates", async () => {
  const f = await fixture();
  const token = await f.lease();
  const fence = {
    v: 1,
    session: f.conversation,
    run: 1,
    fencing_token: token,
    bearer: f.sourceBearer,
  } as const;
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
  const move = await f.record();
  await move.prepare();
  await expect(move.stop(token)).rejects.toThrow("must finish its turn");
  const waiting = (await f.read()).head;
  expect(waiting?.active_delivery_state).toBe("delivery-started");
  expect(waiting?.device_move?.source_stopped_at).toBeUndefined();
  expect(
    await f.t.mutation(internal.edgeDelivery.settle, {
      ...permit,
      outcome: "applied",
    }),
  ).toMatchObject({ status: "recorded" });
  await move.stop(token);
  await move.begin();
  await move.ready();
  await move.activate();
  const { head } = await f.read();
  expect(head?.active_delivery_state).toBeUndefined();
  expect(head?.current_epoch).toBe(2);
});

test("activation requires the recorded attempt even after the active slot is clear", async () => {
  const f = await fixture();
  const token = await f.lease();
  const fence = {
    v: 1,
    session: f.conversation,
    run: 1,
    fencing_token: token,
    bearer: f.sourceBearer,
  } as const;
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
  await f.t.mutation(internal.edgeDelivery.start, permit);
  const move = await f.record();
  await move.prepare();
  expect(
    await f.t.mutation(internal.edgeDelivery.settle, {
      ...permit,
      outcome: "applied",
    }),
  ).toMatchObject({ status: "recorded" });
  await move.stop(token);
  await move.begin();
  await move.ready();

  const attempt = await f.t.run(async ({ db }) => {
    const id = db.normalizeId("delivery_attempts", next.attempt_id)!;
    const row = await db.get(id);
    if (!row) throw new Error("Expected recorded attempt");
    await db.patch(id, { completed_at: undefined });
    return row;
  });
  await expect(move.activate()).rejects.toThrow(
    "source delivery attempt is not terminal",
  );
  await f.t.run(({ db }) =>
    db.patch(attempt._id, { completed_at: attempt.completed_at }),
  );
  expect(await move.activate()).toEqual({ epoch: 2 });
});

test("a ready destination cannot activate while the recorded source attempt is ambiguous", async () => {
  const f = await fixture();
  const token = await f.lease();
  const fence = {
    v: 1,
    session: f.conversation,
    run: 1,
    fencing_token: token,
    bearer: f.sourceBearer,
  } as const;
  const next = await f.t.mutation(internal.edgeDelivery.next, fence);
  if (next.status !== "permit") throw new Error("Expected a source permit");
  expect(
    await f.t.mutation(internal.edgeDelivery.start, {
      ...fence,
      delivery_id: next.delivery_id,
      attempt_id: next.attempt_id,
      seq: next.seq,
      intent: next.intent,
      sender: next.sender,
    }),
  ).toMatchObject({ status: "started" });
  const move = await f.record();
  await move.prepare();
  jest.setSystemTime(start + 1);
  await f.register(f.sourceBearer, machine, "source-next-boot");
  await move.replacement("source-next-boot");
  await move.begin();
  await move.ready();
  expect((await f.read()).head?.active_delivery_state).toBe("ambiguous");
  await expect(move.activate()).rejects.toThrow(
    "source delivery attempt is not terminal",
  );
  expect((await f.read()).head?.owner_user_id).toBe(f.owner);
});
