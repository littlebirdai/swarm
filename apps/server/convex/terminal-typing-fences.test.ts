import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import {
  DEVICE_BOUND_TOKEN_PREFIX,
  presentToken,
} from "@platform/auth/tokenFormat";
import { fixtureRows } from "../test-helpers/rows.testkit";
import { terminalTypingFixture } from "../test-helpers/terminal-typing.testkit";
import { deviceId } from "../test-helpers/terminal-watch.testkit";
import { api, internal } from "./_generated/api";

const typing = api.terminalInput;

beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
});

type Fixture = Awaited<ReturnType<typeof terminalTypingFixture>>;
const claim = (f: Fixture) => f.t.run(({ db }) => db.query("claims").unique());

test("idle polls with an unchanged acknowledgement keep the device fence live", async () => {
  const f = await terminalTypingFixture();
  await f.report(1);
  const poll = await f.poll();
  if (poll.status !== "ok") throw new Error("Expected a control frame");
  const seq = poll.control.sequence;
  expect(poll.control.token).toBeNull();
  expect(await f.poll(seq, null)).toEqual(poll);
  const firstDeadline = (await claim(f))?.terminal?.live_until;
  for (let i = 0; i < 2; i++) {
    jest.advanceTimersByTime(20_000);
    expect(await f.poll(seq, null)).toEqual(poll);
  }
  expect((await claim(f))?.terminal?.live_until).toBe(firstDeadline! + 40_000);
  expect(await f.owner.query(typing.status, f.args)).toMatchObject({
    busy: false,
  });
  jest.advanceTimersByTime(30_000);
  expect(await f.owner.query(typing.status, f.args)).toBeNull();
});

test("reporting the same expired pane clears the holder and unsent input", async () => {
  const f = await terminalTypingFixture();
  await f.report(1);
  const control = await f.grantAndFocus();
  await f.poll(control.sequence);
  expect(await f.send()).toEqual({ status: "accepted" });
  jest.setSystemTime(Date.now() + 31_000);
  expect((await claim(f))?.holder).toBe(f.ids.viewer);
  expect((await claim(f))?.terminal?.pending_input).toBe("61");
  expect(await f.report(1, "started")).toMatchObject({ status: "ok" });
  const reopened = await claim(f);
  expect(reopened?.holder).toBeUndefined();
  expect(reopened?.lease_until).toBe(0);
  expect(reopened?.terminal?.pending_input).toBeUndefined();
  expect(reopened?.terminal?.sequence).toBeGreaterThan(control.sequence);
  expect(await f.poll()).not.toHaveProperty("input");
});

test("a non-owner bound to an identical device ID cannot extend the pane fence", async () => {
  const f = await terminalTypingFixture();
  const secret = DEVICE_BOUND_TOKEN_PREFIX + "terminal-non-owner";
  await f.t.run(async ({ db }) => {
    const rows = fixtureRows(db, "terminal non-owner bound token");
    await rows.device(f.ids.viewer, { device_id: deviceId });
    const token = await rows.token(f.ids.viewer, secret);
    await db.patch(token, { device_id: deviceId });
  });
  await f.report(1);
  const deadline = (await claim(f))?.terminal?.live_until;
  jest.advanceTimersByTime(10_000);
  const foreign = {
    ...f.machine,
    pane_instance: 1,
    api_token: presentToken(secret, deviceId),
  };
  expect(
    await f.t.mutation(typing.cliReportPane, {
      ...foreign,
      observation: "started",
      watch_pane_instance: "pane-generation",
    }),
  ).toEqual({ status: "stale" });
  expect(await f.t.mutation(typing.cliPoll, foreign)).toEqual({
    status: "stale",
  });
  expect((await claim(f))?.terminal?.live_until).toBe(deadline);
});

test("a bound watch generation cannot change within a pane instance", async () => {
  const f = await terminalTypingFixture();
  await f.report(1);
  const before = await claim(f);
  jest.advanceTimersByTime(10_000);
  const report = {
    ...f.machine,
    observation: "started" as const,
    watch_pane_instance: "different-generation",
  };
  expect(
    await f.t.mutation(typing.cliReportPane, { ...report, pane_instance: 1 }),
  ).toEqual({ status: "stale" });
  expect(await claim(f)).toEqual(before);
  expect(
    await f.t.mutation(typing.cliReportPane, { ...report, pane_instance: 2 }),
  ).toMatchObject({ status: "ok", last_pane_instance: 2 });
  expect((await claim(f))?.terminal?.watch_pane_instance).toBe(
    "different-generation",
  );
});

const budgets = { documentsRead: 350, documentsWritten: 225 };
const grantsOf = async (
  db: Parameters<Parameters<Fixture["t"]["run"]>[0]>[0]["db"],
  f: Fixture,
) =>
  (await db.query("session_participants").collect()).filter(
    (row) => row.conversation_id === f.ids.conversation_id,
  );
const grants = (f: Fixture) =>
  f.t.run(async ({ db }) =>
    (await db.query("session_participants").collect()).filter(
      (row) => row.rung === "type",
    ),
  );

async function seedGrantBatch(f: Fixture) {
  await f.t.run(async ({ db }) => {
    for (const row of await grantsOf(db, f)) await db.delete(row._id);
  });
  for (let page = 0; page < 5; page++) {
    await f.t.run(async ({ db }) => {
      const rows = fixtureRows(db, `terminal typing cleanup page ${page}`);
      for (let i = 0; i < (page === 4 ? 49 : 50); i++) {
        const conversation_id = await rows.conversation(f.ids.owner, {
          team_id: f.ids.team,
        });
        await db.insert("session_participants", {
          conversation_id,
          user_id: f.ids.viewer,
          rung: "type",
          granted_by: f.ids.owner,
          granted_at: Date.now(),
          membership: f.ids.membership,
          grantor_membership: f.ids.ownerMembership,
          device_id: deviceId,
          revision: 1,
          updated_at: Date.now(),
        });
      }
    });
  }
  await f.report(1);
  const control = await f.grantAndFocus();
  await f.poll(control.sequence);
  expect(await f.send()).toEqual({ status: "accepted" });
  expect(await grants(f)).toHaveLength(250);
}

test.each(["owner", "viewer"] as const)(
  "departing %s Type rungs are fenced immediately and purged in bounded pages",
  async (departing) => {
    const f = await terminalTypingFixture(budgets);
    await seedGrantBatch(f);
    await f.t.run(async ({ db }) => {
      const second = await db
        .query("team_memberships")
        .withIndex("by_user_team", (q) =>
          q.eq("user_id", f.ids.secondViewer).eq("team_id", f.ids.team),
        )
        .unique();
      await db.patch(second!._id, { role: "admin" });
    });
    await f.second.mutation(api.teams.removeFromTeam, {
      team_id: f.ids.team,
      user_id: f.ids[departing],
    });
    const remaining = await grants(f);
    if (departing === "viewer") {
      expect(remaining.length).toBeGreaterThanOrEqual(150);
      expect(remaining.length).toBeLessThan(250);
    } else expect(remaining).toHaveLength(250);
    expect(
      remaining.some((row) => row.conversation_id === f.ids.conversation_id),
    ).toBe(true);

    await f.t.run(({ db }) =>
      fixtureRows(db, "terminal member rejoins before purge").membership(
        f.ids[departing],
        f.ids.team,
        { visibility: "full" },
      ),
    );
    expect(
      await f.viewer.mutation(api.terminalWatch.watch, {
        ...f.lease,
        renew: false,
      }),
    ).toBe(false);
    expect(await f.focus(f.viewer, "rejoined-before-cleanup", 1)).toEqual({
      status: "forbidden",
    });
    expect(await f.poll()).not.toHaveProperty("input");
    expect((await claim(f))?.terminal?.pending_input).toBeUndefined();
    await f.t.finishAllScheduledFunctions(() => jest.runAllTimers());
    expect(await grants(f)).toEqual([]);
    const lease = await f.enable();
    expect(
      await f.viewer.mutation(api.terminalWatch.watch, {
        ...lease,
        renew: false,
      }),
    ).toBe(true);
    expect(await f.focus(f.viewer, "granted-again", 1)).toMatchObject({
      status: "held",
    });
  },
);

test("a Type rung whose grantor membership ended needs a fresh grant", async () => {
  const f = await terminalTypingFixture();
  await f.report(1);
  expect(await f.grant()).toBe(true);
  const [old] = await grants(f);
  await f.t.run(({ db }) =>
    db.patch(old!._id, { grantor_membership: undefined }),
  );
  expect(await f.focus()).toEqual({ status: "forbidden" });
  expect(await f.grant()).toBe(true);
  expect(await f.focus()).toMatchObject({ status: "held", token: 1 });
  expect(await grants(f)).toMatchObject([
    { grantor_membership: f.ids.ownerMembership },
  ]);
});

test("the daemon can allocate a fresh pane generation without inheriting queued input", async () => {
  const f = await terminalTypingFixture();
  await f.report(1);
  const control = await f.grantAndFocus();
  await f.poll(control.sequence);
  expect(await f.send()).toEqual({ status: "accepted" });
  expect(await f.report(0, "started")).toEqual({
    status: "ok",
    last_pane_instance: 2,
  });
  expect(await f.poll()).toEqual({ status: "stale" });
  expect(await f.poll(undefined, null, 2)).toMatchObject({
    status: "ok",
    control: { token: null },
  });
  expect((await claim(f))?.terminal?.pending_input).toBeUndefined();
  expect(await f.report(0, "ended")).toEqual({ status: "stale" });
  expect(await f.report(2, "ended")).toMatchObject({ status: "ok" });
  expect(await f.report(0, "started")).toEqual({
    status: "ok",
    last_pane_instance: 3,
  });
});

test("a Type rung pinned to another machine cannot type", async () => {
  const f = await terminalTypingFixture();
  await f.report(1);
  expect(await f.grant()).toBe(true);
  const [row] = await grants(f);
  await f.t.run(({ db }) => db.patch(row!._id, { device_id: "other-device" }));
  expect(await f.focus()).toEqual({ status: "forbidden" });
});

test("a Type rung whose person membership ended cannot type", async () => {
  const f = await terminalTypingFixture();
  await f.report(1);
  expect(await f.grant()).toBe(true);
  const [row] = await grants(f);
  const other = await f.t.run(({ db }) =>
    fixtureRows(db, "terminal person pin").membership(
      f.ids.viewer,
      f.ids.otherTeam,
    ),
  );
  await f.t.run(({ db }) => db.patch(row!._id, { membership: other }));
  expect(await f.focus()).toEqual({ status: "forbidden" });
});
