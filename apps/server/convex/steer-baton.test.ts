import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { asUser, serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import { api } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { claim } from "./lib/claims";

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

type Holder = "owner" | "mate" | "stranger";

async function fixture(
  holderRole: Holder = "owner",
  fields: Partial<Doc<"conversations">> = {},
) {
  const t = serverTest();
  const ids = await t.run(async (ctx) => {
    const rows = fixtureRows(ctx.db, "steer-baton-lease");
    const owner = await rows.user();
    const mate = await rows.user();
    const stranger = await rows.user();
    const team = await rows.team();
    await rows.membership(owner, team, { visibility: "full" });
    const mateMembership = await rows.membership(mate, team);
    const conversation = await rows.conversation(owner, {
      status: "active",
      team_id: team,
      team_visibility: "full",
      is_private: false,
      ...fields,
    });
    const other = await rows.conversation(owner, { status: "active" });
    const holder = { owner, mate, stranger }[holderRole];
    const held = await claim(ctx, {
      kind: "steer",
      id: conversation,
      holder,
      steering: { mode: "contested" },
      requestId: "steer",
      expectedToken: 0,
    });
    if (held.status !== "held") throw new Error("Expected a held baton");
    return {
      owner,
      stranger,
      holder,
      conversation,
      other,
      mateMembership,
      token: held.token,
    };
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

  const lost = await fixture("stranger");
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

test("a teammate drives a team session, and loses the baton when they leave the team", async () => {
  const f = await fixture("mate");
  expect(
    await f.as(f.ids.holder).mutation(api.steerBaton.renew, f.args),
  ).toMatchObject({ status: "held" });
  await f.t.run(({ db }) => db.delete(f.ids.mateMembership));
  expect(
    await f.as(f.ids.holder).mutation(api.steerBaton.renew, f.args),
  ).toEqual({ status: "stale" });
});

test("only the owner renews the baton of a hosted session", async () => {
  const mate = await fixture("mate", { agent_type: "codecast" });
  expect(
    await mate.as(mate.ids.holder).mutation(api.steerBaton.renew, mate.args),
  ).toEqual({ status: "stale" });
  const owner = await fixture("owner", { agent_type: "codecast" });
  expect(
    await owner.as(owner.ids.holder).mutation(api.steerBaton.renew, owner.args),
  ).toMatchObject({ status: "held" });
});

test("nobody renews the baton of a session that a safety stop blocks", async () => {
  const f = await fixture("owner", { pending_api_error_kind: "safety" });
  const before = (await f.lease())?.lease_until;
  jest.advanceTimersByTime(10_000);
  expect(
    await f.as(f.ids.holder).mutation(api.steerBaton.renew, f.args),
  ).toEqual({ status: "stale" });
  expect((await f.lease())?.lease_until).toBe(before);
});

test("a token from another session neither renews nor releases this one", async () => {
  const f = await fixture();
  const elsewhere = { conversation_id: f.ids.other, token: f.ids.token };
  expect(
    await f.as(f.ids.holder).mutation(api.steerBaton.renew, elsewhere),
  ).toEqual({ status: "stale" });
  expect(
    await f.as(f.ids.holder).mutation(api.steerBaton.release, elsewhere),
  ).toEqual({ status: "stale" });
  expect((await f.lease())?.holder).toBe(f.ids.holder);
});

test("a stale token does not release the baton", async () => {
  const f = await fixture();
  expect(
    await f
      .as(f.ids.holder)
      .mutation(api.steerBaton.release, { ...f.args, token: f.args.token + 1 }),
  ).toEqual({ status: "stale" });
  expect((await f.lease())?.holder).toBe(f.ids.holder);
});
