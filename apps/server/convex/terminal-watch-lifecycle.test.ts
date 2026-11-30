import { expect, test } from "bun:test";
import { api } from "./_generated/api";
import { terminalWatchFixture } from "../test-helpers/terminal-watch.testkit";

const watch = api.terminalWatch;

test("a lowered viewer needs a fresh Type grant to watch again", async () => {
  const { args, owner, viewer, ids, start, grantType } =
    await terminalWatchFixture();
  const { lease } = await start();
  await owner.mutation(api.participants.lower, {
    ...args,
    user_id: ids.viewer,
    rung: "drive",
  });
  expect(await viewer.mutation(watch.watch, { ...lease, renew: false })).toBe(
    false,
  );
  expect(await viewer.mutation(watch.open, args)).toBeNull();
  await grantType();
  expect(await viewer.mutation(watch.open, args)).toBe(lease.share);
  expect(await viewer.mutation(watch.watch, { ...lease, renew: false })).toBe(
    true,
  );
});

test.each(["team", "device", "expired bind"] as const)(
  "owner status turns off after a %s change",
  async (change) => {
    const { t, args, ids, owner, viewer, start, grantType } =
      await terminalWatchFixture();
    if (change === "expired bind") {
      await grantType();
      expect(await viewer.mutation(watch.open, args)).not.toBeNull();
      expect(await owner.query(watch.status, args)).toEqual({ role: "owner" });
      await t.run(async ({ db }) => {
        const row = await db.query("terminal_watch_shares").first();
        await db.patch(row!._id, { bind_expires_at: Date.now() - 1 });
      });
    } else {
      await start();
      await t.run(({ db }) =>
        db.patch(
          ids.conversation_id,
          change === "team"
            ? { team_id: ids.otherTeam }
            : { owner_device_id: "other-device" },
        ),
      );
    }
    expect(await owner.query(watch.status, args)).toBeNull();
  },
);

test("a replaced pane cleans the full binding even after more than one deletion page", async () => {
  const { t, ids, start } = await terminalWatchFixture();
  const { lease, push } = await start();
  await t.run(async ({ db }) => {
    for (let i = 0; i < 105; i++)
      await db.insert("terminal_watch_viewers", {
        share: lease.share,
        user_id: ids.viewer,
        expires_at: 1,
        revoked: true,
      });
  });
  expect(
    await t.mutation(watch.cliPush, { ...push, pane_instance: "replaced" }),
  ).toEqual({ stop: true });
  expect(
    await t.run(({ db }) => db.query("terminal_watch_shares").collect()),
  ).toEqual([]);
  expect(
    await t.run(({ db }) => db.query("terminal_watch_screens").collect()),
  ).toEqual([]);
  expect(
    await t.run(({ db }) => db.query("terminal_watch_viewers").collect()),
  ).toEqual([]);
});

test("leave removes matching presence rows and preserves another viewer", async () => {
  const { t, ids, viewer, start } = await terminalWatchFixture();
  const { lease } = await start();
  await t.run(async ({ db }) => {
    for (const user_id of [ids.viewer, ids.secondViewer])
      await db.insert("terminal_watch_viewers", {
        share: lease.share,
        user_id,
        expires_at: Date.now() + 1000,
        revoked: false,
      });
  });
  expect(await viewer.mutation(watch.leave, lease)).toBe(true);
  expect(
    await t.run(async ({ db }) =>
      (await db.query("terminal_watch_viewers").collect()).map(
        (v) => v.user_id,
      ),
    ),
  ).toEqual([ids.secondViewer]);
});
