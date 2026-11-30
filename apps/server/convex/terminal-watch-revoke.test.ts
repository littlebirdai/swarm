import { expect, test } from "bun:test";
import {
  deviceId,
  terminalWatchFixture,
} from "../test-helpers/terminal-watch.testkit";
import { api } from "./_generated/api";

const watch = api.terminalWatch;

test("a replaced pane hides the screen and the old binding cannot bind again", async () => {
  const { viewer, t, start, enable, token } = await terminalWatchFixture();
  const { lease, push } = await start();
  expect(
    await t.mutation(watch.cliPush, { ...push, pane_instance: "replaced" }),
  ).toEqual({ stop: true });
  expect(await viewer.query(watch.screen, lease)).toBeNull();
  expect(await viewer.mutation(watch.watch, { ...lease, renew: true })).toBe(
    false,
  );
  const current = await enable();
  expect(await viewer.query(watch.screen, lease)).toBeNull();
  expect(
    await t.mutation(watch.cliBind, {
      api_token: token,
      device_id: deviceId,
      share: lease.share,
      pane_instance: "the revoked pane",
    }),
  ).toBe(false);
  expect(current.share).not.toBe(lease.share);
});

test("a teammate cannot watch once the session becomes private", async () => {
  const { args, viewer, t, start } = await terminalWatchFixture();
  const { lease } = await start();
  expect(await viewer.query(watch.screen, lease)).not.toBeNull();
  await t.run(({ db }) =>
    db.patch(args.conversation_id, { team_visibility: "private" }),
  );
  expect(await viewer.query(watch.screen, lease)).toBeNull();
  expect(await viewer.mutation(watch.watch, { ...lease, renew: true })).toBe(
    false,
  );
});
