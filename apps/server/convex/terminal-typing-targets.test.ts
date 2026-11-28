import { afterEach, beforeEach, expect, jest, test } from "bun:test";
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
