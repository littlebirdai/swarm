import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import {
  BATON_CONVERTED_START_REASON,
  TAKEOVER_FENCE_CAPABILITY,
} from "@codecast/edge-contract";
import { asUser } from "../test-helpers/database.testkit";
import { start } from "../test-helpers/run-lease.testkit";
import {
  observed,
  steerDeliveryFixture as fixture,
} from "../test-helpers/steer-delivery.testkit";
import { api } from "./_generated/api";

beforeEach(() => {
  setSystemTime(new Date(start));
});

afterEach(() => {
  setSystemTime();
});

async function message(f: Awaited<ReturnType<typeof fixture>>, id: string) {
  return (await f.rows()).messages.find((row) => row.client_id === id);
}

test("a starter steer acknowledged before a teammate's send moves onto the new token and delivers once", async () => {
  const f = await fixture();
  await f.send("starter-steer", observed);
  await f.send("teammate", observed, f.other);
  expect(await message(f, "starter-steer")).toMatchObject({
    delivery_intent: "steer",
    delivery_baton_token: null,
    delivery_status: "pending",
  });

  const steer = await f.permit();
  expect(await message(f, "starter-steer")).toMatchObject({
    delivery_baton_token: 1,
    delivery_status: "claimed",
  });
  expect(steer.selected).toMatchObject({
    delivery_id: "starter-steer",
    intent: "steer",
    baton_token: 1,
    state: "new",
  });
  expect(await f.begin(steer.request)).toMatchObject({ status: "started" });
  expect(await f.settle(steer.request, "applied")).toMatchObject({
    status: "recorded",
  });
  expect(await f.next()).toMatchObject({ status: "empty" });
  const rows = await f.rows();
  expect(
    rows.attempts.filter((a) => a.delivery_id === "starter-steer"),
  ).toMatchObject([{ state: "delivered" }]);
  expect(await message(f, "starter-steer")).toMatchObject({
    delivery_status: "delivered",
  });
});

test("a starter steer the machine received but did not start is handed out again with the new token", async () => {
  const f = await fixture();
  await f.send("starter-steer", observed);
  const old = await f.permit();
  expect(old.selected).toMatchObject({
    delivery_id: "starter-steer",
    baton_token: null,
  });
  await f.send("teammate", observed, f.other);

  expect(await f.begin(old.request)).toMatchObject({
    status: "rejected",
    reason: BATON_CONVERTED_START_REASON,
  });
  const again = await f.permit();
  expect(again.selected).toMatchObject({
    delivery_id: "starter-steer",
    intent: "steer",
    baton_token: 1,
    state: "new",
  });
  expect(again.request.attempt_id).not.toBe(old.request.attempt_id);
  expect(await f.begin(again.request)).toMatchObject({ status: "started" });
  expect(await f.begin(old.request)).toMatchObject({ status: "rejected" });
  expect(await f.settle(again.request, "applied")).toMatchObject({
    status: "recorded",
  });
  const attempts = (await f.rows()).attempts.filter(
    (a) => a.delivery_id === "starter-steer",
  );
  expect(attempts.map((a) => [a.state, a.failure_code])).toEqual([
    ["failed-before-effect", "BATON_CONVERTED"],
    ["delivered", undefined],
  ]);
});

test("older unswept steers ahead of the starter steer do not keep it from its token", async () => {
  const f = await fixture();
  const older = Array.from({ length: 64 }, (_, i) => `older-${i}`);
  for (const id of older) await f.send(id, observed);
  await f.t.run(async ({ db }) => {
    for (const row of await db.query("pending_messages").collect())
      if (older.includes(row.client_id!))
        await db.patch(row._id, {
          delivery_observed_turn: { ...observed, id: "older-turn" },
        });
  });
  await f.send("starter-steer", observed);
  await f.send("teammate", observed, f.other);

  let selected = await f.next();
  for (let tries = 0; selected.status === "empty" && tries < 3; tries++)
    selected = await f.next();
  expect(selected).toMatchObject({
    status: "permit",
    delivery_id: "starter-steer",
    baton_token: 1,
  });
  const rows = await f.rows();
  expect(
    rows.messages
      .filter((row) => older.includes(row.client_id!))
      .every((row) => row.delivery_disposition_reason === "stale-turn"),
  ).toBe(true);
});

test("a started starter steer that fails before effect after the claim is delivered with the new token", async () => {
  const f = await fixture();
  await f.send("starter-steer", observed);
  const first = await f.permit();
  expect(first.selected).toMatchObject({ baton_token: null });
  expect(await f.begin(first.request)).toMatchObject({ status: "started" });
  await f.send("teammate", observed, f.other);
  expect(
    await f.settle(first.request, "failed", { retryable: true }),
  ).toMatchObject({ status: "recorded" });
  expect(await message(f, "starter-steer")).toMatchObject({
    delivery_status: "pending",
    delivery_baton_token: null,
  });

  const retry = await f.permit();
  expect(retry.selected).toMatchObject({
    delivery_id: "starter-steer",
    intent: "steer",
    baton_token: 1,
  });
  expect(await f.begin(retry.request)).toMatchObject({ status: "started" });
  expect(await f.settle(retry.request, "applied")).toMatchObject({
    status: "recorded",
  });
  expect(await message(f, "starter-steer")).toMatchObject({
    delivery_status: "delivered",
  });
});

test("an untokened steer from anyone but the starter is not moved onto the starter's token", async () => {
  const f = await fixture();
  await f.send("starter-steer", observed);
  await f.send("forged", observed);
  await f.t.run(async ({ db }) => {
    const row = (await db
      .query("pending_messages")
      .withIndex("by_conversation_client_id", (q) =>
        q.eq("conversation_id", f.conversation).eq("client_id", "forged"),
      )
      .unique())!;
    await db.patch(row._id, { from_user_id: f.other });
  });
  await f.send("teammate", observed, f.other);
  expect(await message(f, "forged")).toMatchObject({
    delivery_baton_token: null,
  });
  expect((await f.permit()).selected).toMatchObject({
    delivery_id: "starter-steer",
    baton_token: 1,
  });
  expect(await message(f, "forged")).toMatchObject({
    delivery_status: "rejected",
    delivery_disposition_reason: "stale-baton",
  });
});

for (const [name, contested] of [
  ["an untokened starter steer", false],
  ["a starter steer moved onto the first token", true],
] as const)
  test(`${name} is refused after the owner takes over`, async () => {
    const f = await fixture();
    await f.t.run(async ({ db }) => {
      const binding = (await db.get(f.binding))!;
      await db.patch(f.binding, {
        capabilities: [...binding.capabilities!, TAKEOVER_FENCE_CAPABILITY],
      });
    });
    await f.send("starter-steer", observed);
    if (contested) await f.send("teammate", observed, f.other);
    const taken = await asUser(f.t, f.other).mutation(
      api.collab.takeOverSteer,
      {
        conversation_id: f.conversation,
        expected: observed,
        expected_holder: f.owner,
        expected_token: contested ? 1 : null,
      },
    );
    expect(taken.status).toBe("granted");
    const fence = await f.next();
    if (fence.status !== "takeover_fence")
      throw new Error("Expected takeover fence");
    const { fence_id, turn, baton_token } = fence;
    const ack = await f.t.fetch("/edge/v1/takeover.ack", {
      method: "POST",
      headers: { authorization: `Bearer ${f.bearer}` },
      body: JSON.stringify({ ...f.fence, fence_id, turn, baton_token }),
    });
    expect(await ack.json()).toMatchObject({ status: "recorded" });
    expect(await f.next()).toMatchObject({ status: "empty" });
    expect(await message(f, "starter-steer")).toMatchObject({
      delivery_status: "rejected",
      delivery_disposition_reason: "stale-baton",
    });
  });
