import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { asUser, serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { claim } from "./lib/claims";

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

async function fixture(holderHasAccess = true) {
  const t = serverTest();
  const ids = await t.run(async (ctx) => {
    const rows = fixtureRows(ctx.db, "steer-baton-lease");
    const owner = await rows.user();
    const stranger = await rows.user();
    const conversation = await rows.conversation(owner, { status: "active" });
    const holder = holderHasAccess ? owner : stranger;
    const held = await claim(ctx, {
      kind: "steer",
      id: conversation,
      holder,
      steering: { mode: "contested" },
      requestId: "steer",
      expectedToken: 0,
    });
    if (held.status !== "held") throw new Error("Expected a held baton");
    return { owner, stranger, holder, conversation, token: held.token };
  });
  const lease = () => t.run(async ({ db }) => db.query("claims").unique());
  const as = (user: Id<"users">) => asUser(t, user);
  const args = { conversation_id: ids.conversation, token: ids.token };
  return { t, ids, lease, as, args };
}

test("the holder renews the baton while they drive, past the first lease", async () => {
  const f = await fixture();
  jest.advanceTimersByTime(20_000);
  expect(
    await f.as(f.ids.holder).mutation(api.steerBaton.renew, f.args),
  ).toEqual({ status: "held", remainingMs: 30_000 });
  expect((await f.lease())?.lease_until).toBe(Date.now() + 30_000);
  jest.advanceTimersByTime(25_000);
  expect(
    await f.as(f.ids.holder).mutation(api.steerBaton.renew, f.args),
  ).toMatchObject({ status: "held" });
});

test("a lease that is not renewed ends by its own expiry", async () => {
  const f = await fixture();
  jest.advanceTimersByTime(30_001);
  expect(
    await f.as(f.ids.holder).mutation(api.steerBaton.renew, f.args),
  ).toEqual({ status: "stale" });
});

test("another person, a stale token and a holder without access cannot renew", async () => {
  const f = await fixture();
  const before = (await f.lease())?.lease_until;
  jest.advanceTimersByTime(10_000);
  expect(
    await f.as(f.ids.stranger).mutation(api.steerBaton.renew, f.args),
  ).toEqual({ status: "stale" });
  expect(
    await f
      .as(f.ids.holder)
      .mutation(api.steerBaton.renew, { ...f.args, token: f.args.token + 1 }),
  ).toEqual({ status: "stale" });
  expect((await f.lease())?.lease_until).toBe(before);

  const lost = await fixture(false);
  expect(
    await lost.as(lost.ids.holder).mutation(api.steerBaton.renew, lost.args),
  ).toEqual({ status: "stale" });
});

test("the holder releases the baton, and nobody else can", async () => {
  const f = await fixture();
  expect(
    await f.as(f.ids.stranger).mutation(api.steerBaton.release, f.args),
  ).toEqual({ status: "stale" });
  expect((await f.lease())?.holder).toBe(f.ids.holder);
  expect(
    await f.as(f.ids.holder).mutation(api.steerBaton.release, f.args),
  ).toEqual({ status: "released" });
  expect((await f.lease())?.holder).toBeUndefined();
  expect(
    await f.as(f.ids.holder).mutation(api.steerBaton.renew, f.args),
  ).toEqual({ status: "stale" });
});
