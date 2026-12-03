import { expect, test } from "bun:test";
import { serverTest } from "../../test-helpers/database.testkit";
import { fixtureRows } from "../../test-helpers/rows.testkit";
import { hashToken } from "../apiTokens";
import { DAEMON_COMMAND_POLL_PATH } from "./daemon-command-poll-route";

const TOKEN = "daemon-command-poll-token";
const DEVICE = "poll-mac";

async function world() {
  const t = serverTest();
  const now = Date.now();
  const ids = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "daemon command poll");
    const user = await rows.user({ daemon_last_seen: now - 60_000 });
    await db.insert("api_tokens", {
      user_id: user,
      token_hash: await hashToken(TOKEN),
      name: "cli",
      created_at: now,
      last_used_at: now,
    });
    const device = await rows.device(user, {
      device_id: DEVICE,
      last_seen: now - 60_000,
    });
    const command = await db.insert("daemon_commands", {
      user_id: user,
      command: "kill_session",
      args: JSON.stringify({ conversation_id: "c-1" }),
      target_device_id: DEVICE,
      created_at: now,
    });
    return { user, device, command };
  });
  const snapshot = () =>
    t.run(async ({ db }) => ({
      user: await db.get(ids.user),
      device: await db.get(ids.device),
    }));
  return { t, ids, snapshot };
}

const poll = (t: ReturnType<typeof serverTest>, body: object) =>
  t.fetch(DAEMON_COMMAND_POLL_PATH, {
    method: "POST",
    body: JSON.stringify(body),
  });

test("the command poll delivers this device's pending commands without writing presence", async () => {
  const { t, ids, snapshot } = await world();
  const before = await snapshot();
  const response = await poll(t, {
    api_token: TOKEN,
    device_id: DEVICE,
    boot_id: "boot-1",
  });
  expect(response.status, await response.clone().text()).toBe(200);
  const { commands } = (await response.json()) as {
    commands: { id: string; command: string }[];
  };
  expect(commands.map((c) => [c.id, c.command])).toEqual([
    [ids.command, "kill_session"],
  ]);
  expect(await snapshot()).toEqual(before);
});

test("the command poll withholds commands targeted at another device", async () => {
  const { t } = await world();
  const response = await poll(t, {
    api_token: TOKEN,
    device_id: "other-mac",
    boot_id: "boot-1",
  });
  expect(response.status).toBe(200);
  expect(((await response.json()) as { commands: unknown[] }).commands).toEqual(
    [],
  );
});

test("the command poll answers no commands to an unknown token", async () => {
  const { t } = await world();
  const response = await poll(t, { api_token: "nope", device_id: DEVICE });
  expect(((await response.json()) as { commands: unknown[] }).commands).toEqual(
    [],
  );
});
