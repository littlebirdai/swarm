import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import {
  DEVICE_BOUND_TOKEN_PREFIX,
  presentToken,
} from "@platform/auth/tokenFormat";
import { fixtureRows } from "../test-helpers/rows.testkit";
import { terminalTypingFixture } from "../test-helpers/terminal-typing.testkit";
import {
  deviceId,
  enableTerminalWatchingForTests,
  target,
} from "../test-helpers/terminal-watch.testkit";
import { api } from "./_generated/api";

enableTerminalWatchingForTests();

const typing = api.terminalInput;

beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
});

test("the machine lists only conversations with a typing grant and drops a revoked one", async () => {
  const f = await terminalTypingFixture();
  const machine = { api_token: f.token, device_id: deviceId };
  expect(await f.t.query(typing.cliTypingTargets, machine)).toEqual([]);
  expect(await f.grant()).toBe(true);
  expect(await f.t.query(typing.cliTypingTargets, machine)).toEqual([
    f.ids.conversation_id,
  ]);
  expect(
    await f.t.query(typing.cliTypingBindings, {
      ...machine,
      conversation_ids: [f.ids.conversation_id],
    }),
  ).toEqual([
    {
      conversation_id: f.ids.conversation_id,
      tmux_session: target,
      agent_started_at: f.machine.agent_started_at,
    },
  ]);
  expect(await f.grant(f.ids.viewer, false)).toBe(true);
  expect(await f.t.query(typing.cliTypingTargets, machine)).toEqual([]);
});

test("another machine and a bad credential see no typing targets or bindings", async () => {
  const f = await terminalTypingFixture();
  expect(await f.grant()).toBe(true);
  for (const machine of [
    { api_token: f.token, device_id: "another-device" },
    { api_token: "not-a-token", device_id: deviceId },
  ]) {
    expect(await f.t.query(typing.cliTypingTargets, machine)).toEqual([]);
    expect(
      await f.t.query(typing.cliTypingBindings, {
        ...machine,
        conversation_ids: [f.ids.conversation_id],
      }),
    ).toEqual([]);
  }
});

test("a stale lease cannot send after its grant is revoked", async () => {
  const f = await terminalTypingFixture();
  await f.report(1);
  const control = await f.grantAndFocus();
  await f.poll(control.sequence);
  expect(await f.send()).toEqual({ status: "accepted" });
  expect(await f.grant(f.ids.viewer, false)).toBe(true);
  expect(await f.send()).toEqual({ status: "stale" });
});

test("a second machine of the same owner sees only its own typing targets", async () => {
  const f = await terminalTypingFixture();
  const secondSecret = DEVICE_BOUND_TOKEN_PREFIX + "second-daemon-token";
  const second = {
    api_token: presentToken(secondSecret, "other-device"),
    device_id: "other-device",
  };
  const elsewhere = await f.t.run(async ({ db }) => {
    const rows = fixtureRows(db, "second typing machine");
    const token = await rows.token(f.ids.owner, secondSecret);
    await db.patch(token, { device_id: "other-device" });
    const conversation_id = await rows.conversation(f.ids.owner, {
      team_id: f.ids.team,
    });
    await db.insert("terminal_typing_grants", {
      conversation_id,
      user_id: f.ids.viewer,
      owner_id: f.ids.owner,
      team_id: f.ids.team,
      device: f.ids.otherDevice,
      device_id: "other-device",
      membership: f.ids.membership,
      owner_membership: f.ids.ownerMembership,
      granted_at: Date.now(),
    });
    return conversation_id;
  });
  const first = { api_token: f.token, device_id: deviceId };
  expect(await f.grant()).toBe(true);
  expect(await f.t.query(typing.cliTypingTargets, first)).toEqual([
    f.ids.conversation_id,
  ]);
  expect(await f.t.query(typing.cliTypingTargets, second)).toEqual([elsewhere]);
  expect(
    await f.t.query(typing.cliTypingBindings, {
      ...second,
      conversation_ids: [f.ids.conversation_id],
    }),
  ).toEqual([]);
});

test("idle polls leave the claim row alone until half of the liveness window is left", async () => {
  const f = await terminalTypingFixture();
  await f.report(1);
  const first = await f.poll();
  if (first.status !== "ok") throw new Error("Expected a control frame");
  const row = () => f.t.run(({ db }) => db.query("claims").unique());
  expect(await f.poll(first.control.sequence, null)).toEqual(first);
  const before = await row();
  jest.advanceTimersByTime(14_000);
  expect(await f.poll(first.control.sequence, null)).toEqual(first);
  expect(await row()).toEqual(before);
  jest.advanceTimersByTime(2_000);
  expect(await f.poll(first.control.sequence, null)).toEqual(first);
  expect((await row())?.terminal?.live_until).toBe(Date.now() + 30_000);
});

test("killing a session deletes its typing grants and closes its pane", async () => {
  const f = await terminalTypingFixture();
  await f.report(1);
  expect(await f.grant()).toBe(true);
  await f.owner.mutation(api.sessionRestart.killSession, f.args);
  const state = await f.t.run(async ({ db }) => ({
    grants: await db.query("terminal_typing_grants").collect(),
    claim: await db.query("claims").unique(),
  }));
  expect(state.grants).toEqual([]);
  expect(state.claim?.terminal?.open).toBe(false);
  expect(
    await f.t.query(typing.cliTypingTargets, {
      api_token: f.token,
      device_id: deviceId,
    }),
  ).toEqual([]);
});

test("moving a session to another machine closes its pane and drops it from the old machine", async () => {
  const f = await terminalTypingFixture();
  await f.report(1);
  expect(await f.grant()).toBe(true);
  const machine = { api_token: f.token, device_id: deviceId };
  expect(await f.t.query(typing.cliTypingTargets, machine)).toEqual([
    f.ids.conversation_id,
  ]);
  await f.owner.mutation(api.devices.setConversationOwner, {
    conversation_id: f.ids.conversation_id,
    owner_device_id: "other-device",
  });
  const state = await f.t.run(async ({ db }) => ({
    grants: await db.query("terminal_typing_grants").collect(),
    claim: await db.query("claims").unique(),
  }));
  expect(state.grants).toEqual([]);
  expect(state.claim?.terminal?.open).toBe(false);
  expect(await f.t.query(typing.cliTypingTargets, machine)).toEqual([]);
  expect(
    await f.t.query(typing.cliTypingBindings, {
      ...machine,
      conversation_ids: [f.ids.conversation_id],
    }),
  ).toEqual([]);
});
