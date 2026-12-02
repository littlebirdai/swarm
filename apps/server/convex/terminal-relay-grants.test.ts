import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  DEVICE_BOUND_TOKEN_PREFIX,
  presentToken,
} from "@platform/auth/tokenFormat";
import { parseRelayGrantClaims } from "@codecast/relay-contract";
import { api } from "./_generated/api";
import { asUser } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import {
  deviceId,
  target,
  terminalWatchFixture,
} from "../test-helpers/terminal-watch.testkit";
import { terminalPaneHub } from "./lib/terminal-pane-hub.rules";

const relayEnv = {
  RELAY_HMAC_KEY: Buffer.alloc(32, 7).toString("base64url"),
  RELAY_AUDIENCE: "cell-A",
  RELAY_PUBLIC_URL: "wss://relay.example.test/relay",
};
const saved = Object.fromEntries(
  Object.keys(relayEnv).map((name) => [name, process.env[name]]),
);

beforeEach(() => Object.assign(process.env, relayEnv));
afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function claimsOf(result: { status: string; token?: string }) {
  if (result.status !== "ok" || !result.token)
    throw new Error(`mint returned ${result.status}`);
  const parsed = parseRelayGrantClaims(
    Buffer.from(result.token.split(".")[1]!, "base64url").toString(),
  );
  if (!parsed.ok) throw new Error("invalid claims");
  return parsed.value;
}

const pane = { device_id: deviceId, target };

test("the pane owner may watch and type on the pane hub", async () => {
  const { owner, ids } = await terminalWatchFixture();
  const hub = await terminalPaneHub(deviceId, target);
  const result = await owner.mutation(api.relayGrants.mintTerminalViewer, pane);
  expect(result).toMatchObject({
    status: "ok",
    url: relayEnv.RELAY_PUBLIC_URL,
    hub,
    publish: ["terminal_watch", "terminal_input"],
  });
  expect(claimsOf(result)).toMatchObject({
    subject: { kind: "user", id: ids.owner },
    grants: [
      {
        kind: "terminal",
        id: hub,
        publish: ["terminal_watch", "terminal_input"],
      },
    ],
  });
});

test("a teammate with the type rung on the session cannot reach the owner's pane hub", async () => {
  const { viewer, grantType, args } = await terminalWatchFixture();
  await grantType();
  expect(
    await viewer.mutation(api.relayGrants.mintTerminalViewer, {
      ...pane,
      ...args,
    }),
  ).toEqual({
    status: "denied",
    omitted: [{ id: target, reason: "inaccessible" }],
  });
  expect(
    await viewer.mutation(api.relayGrants.mintTerminalViewer, pane),
  ).toMatchObject({ status: "denied" });
});

test("a device with a fenced terminal lease gives the owner a watch-only grant", async () => {
  const { t, owner, ids } = await terminalWatchFixture();
  await t.run(async ({ db }) => {
    await db.insert("claims", {
      conversation_id: ids.conversation_id,
      kind: "terminal",
      token: 0,
      pane_instance: 1,
      lease_until: 0,
      terminal: {
        device: ids.device,
        session: ids.session,
        target,
        agent_started_at: 100,
        open: true,
        live_until: Date.now() + 60_000,
        sequence: 1,
      },
    });
  });
  const result = await owner.mutation(api.relayGrants.mintTerminalViewer, pane);
  expect(result).toMatchObject({ status: "ok", publish: ["terminal_watch"] });
  expect(claimsOf(result).grants[0]?.publish).toEqual(["terminal_watch"]);
});

test("the daemon gets a frame-only grant for its own device and nothing else", async () => {
  const { t, ids, token } = await terminalWatchFixture();
  const hub = await terminalPaneHub(deviceId, target);
  const result = await t.mutation(api.relayGrants.mintTerminalMachine, {
    api_token: token,
    ...pane,
  });
  expect(result).toMatchObject({
    status: "ok",
    hub,
    publish: ["terminal_frame", "terminal_clipboard"],
  });
  expect(claimsOf(result)).toMatchObject({
    subject: { kind: "machine", id: deviceId },
    grants: [
      {
        kind: "terminal",
        id: hub,
        publish: ["terminal_frame", "terminal_clipboard"],
      },
    ],
  });
  const otherSecret = DEVICE_BOUND_TOKEN_PREFIX + "synthetic-other-runner";
  await t.run(async ({ db }) => {
    const id = await fixtureRows(db, "terminal machine").token(
      ids.owner,
      otherSecret,
    );
    await db.patch(id, { device_id: "other-device" });
  });
  for (const args of [
    { api_token: "missing", ...pane },
    { api_token: presentToken(otherSecret, "other-device"), ...pane },
  ])
    expect(await t.mutation(api.relayGrants.mintTerminalMachine, args)).toEqual(
      { status: "unauthenticated" },
    );
  expect(
    await t.mutation(api.relayGrants.mintTerminalMachine, {
      api_token: token,
      device_id: deviceId,
      target: "bad target;",
    }),
  ).toEqual({
    status: "denied",
    omitted: [{ id: "bad target;", reason: "inaccessible" }],
  });
  const response = await t.fetch("/cli/terminal/relay-grant", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_token: token, ...pane }),
  });
  expect(await response.json()).toMatchObject({ status: "ok", hub });
});

test("without a relay address no terminal grant is issued", async () => {
  const { t, owner, token } = await terminalWatchFixture();
  delete process.env.RELAY_PUBLIC_URL;
  expect(
    await owner.mutation(api.relayGrants.mintTerminalViewer, pane),
  ).toEqual({ status: "unavailable" });
  expect(
    await t.mutation(api.relayGrants.mintTerminalMachine, {
      api_token: token,
      ...pane,
    }),
  ).toEqual({ status: "unavailable" });
});

test("waking a pane writes one command per debounce window and no frame or keystroke rows", async () => {
  const { t, owner, ids } = await terminalWatchFixture();
  const before = await t.run(async ({ db }) => ({
    commands: (await db.query("daemon_commands").collect()).length,
  }));
  for (let i = 0; i < 10; i++)
    await owner.mutation(api.terminalStream.wakePane, pane);
  const after = await t.run(async ({ db }) => ({
    commands: (await db.query("daemon_commands").collect()).length,
    wakes: await db.query("terminal_pane_wakes").collect(),
  }));
  expect(after.commands - before.commands).toBe(1);
  expect(after.wakes).toEqual([
    expect.objectContaining({
      user_id: ids.owner,
      device_id: deviceId,
      target,
    }),
  ]);
  expect(Object.keys(after.wakes[0]!).sort()).toEqual([
    "_creationTime",
    "_id",
    "device_id",
    "requested_at",
    "target",
    "user_id",
  ]);
  expect(
    await asUser(t, ids.outsider).mutation(api.terminalStream.wakePane, pane),
  ).toEqual({ ok: false, reason: "unknown-device" });
});
