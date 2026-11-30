import { expect, test } from "bun:test";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import {
  deviceId,
  terminalWatchFixture,
} from "../test-helpers/terminal-watch.testkit";

const watch = api.terminalWatch;
type Fixture = Awaited<ReturnType<typeof terminalWatchFixture>>;

test.each([
  ["summary", { team_visibility: "summary" as const }],
  ["private", { team_visibility: "private" as const }],
  ["summary for the owner's membership", null],
])(
  "a Type holder with a share link stops watching when team content becomes %s",
  async (_label, patch) => {
    const { t, ids, owner, viewer, args, start } = await terminalWatchFixture();
    const { lease, push } = await start();
    await t.run(async ({ db }) => {
      await db.insert("share_redemptions", {
        conversation_id: ids.conversation_id,
        user_id: ids.viewer,
        token: "guest-link",
        created_at: Date.now(),
      });
      if (patch) await db.patch(ids.conversation_id, patch);
      else await db.patch(ids.ownerMembership, { visibility: "summary" });
    });
    expect(await viewer.query(watch.screen, lease)).toBeNull();
    expect(await viewer.mutation(watch.watch, { ...lease, renew: true })).toBe(
      false,
    );
    expect(await viewer.mutation(watch.open, args)).toBeNull();
    expect(await owner.query(watch.watchers, args)).toEqual([]);
    expect(await t.mutation(watch.cliPush, push)).toEqual({ stop: true });
  },
);

async function openBinding(fixture: Fixture) {
  const { viewer, args, grantType } = fixture;
  await grantType();
  const share = (await viewer.mutation(watch.open, args))!;
  expect(
    await viewer.mutation(watch.watch, { ...args, share, renew: false }),
  ).toBe(true);
  return share;
}

const bindAs = (fixture: Fixture, share: Id<"terminal_watch_shares">) =>
  fixture.t.mutation(watch.cliBind, {
    api_token: fixture.token,
    device_id: deviceId,
    share,
    pane_instance: "pane-generation",
  });

const streams = (fixture: Fixture) =>
  fixture.t.run(async ({ db }) => ({
    screens: await db.query("terminal_watch_screens").collect(),
    shares: await db.query("terminal_watch_shares").collect(),
    viewers: await db.query("terminal_watch_viewers").collect(),
  }));

test("killing the session removes the terminal binding and its viewers in the same write", async () => {
  const fixture = await terminalWatchFixture();
  const share = await openBinding(fixture);
  await fixture.owner.mutation(api.sessionRestart.killSession, fixture.args);
  expect(await bindAs(fixture, share)).toBe(false);
  expect(await streams(fixture)).toEqual({
    screens: [],
    shares: [],
    viewers: [],
  });
});

test("the machine binding streams nothing for a viewer who lost the Type rung", async () => {
  const fixture = await terminalWatchFixture();
  const share = await openBinding(fixture);
  await fixture.t.run(({ db }) => db.delete(fixture.ids.membership));
  expect(await bindAs(fixture, share)).toBe(true);
  expect((await streams(fixture)).screens).toEqual([]);
});
