import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import {
  DEVICE_BOUND_TOKEN_PREFIX,
  presentToken,
} from "@platform/auth/tokenFormat";
import { fixtureRows } from "../test-helpers/rows.testkit";
import { terminalTypingFixture } from "../test-helpers/terminal-typing.testkit";
import { deviceId, target } from "../test-helpers/terminal-watch.testkit";
import { api } from "./_generated/api";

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
  expect(await f.grant(f.ids.viewer, false)).toBe(true);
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
      owner_device_id: "other-device",
    });
    await db.insert("session_participants", {
      conversation_id,
      user_id: f.ids.viewer,
      rung: "type",
      granted_by: f.ids.owner,
      granted_at: Date.now(),
      membership: f.ids.membership,
      grantor_membership: f.ids.ownerMembership,
      device_id: "other-device",
      revision: 1,
      updated_at: Date.now(),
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

test("killing a session closes its pane and drops it from the typing targets", async () => {
  const f = await terminalTypingFixture();
  await f.report(1);
  expect(await f.grant()).toBe(true);
  await f.owner.mutation(api.sessionRestart.killSession, f.args);
  const claim = await f.t.run(({ db }) => db.query("claims").unique());
  expect(claim?.terminal?.open).toBe(false);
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
  const claim = await f.t.run(({ db }) => db.query("claims").unique());
  expect(claim?.terminal?.open).toBe(false);
  expect(await f.t.query(typing.cliTypingTargets, machine)).toEqual([]);
  expect(
    await f.t.query(typing.cliTypingBindings, {
      ...machine,
      conversation_ids: [f.ids.conversation_id],
    }),
  ).toEqual([]);
});

test("moving a session clears its Type rung behind many other participant rows", async () => {
  const f = await terminalTypingFixture();
  await f.report(1);
  expect(await f.grant()).toBe(true);
  await f.t.run(async ({ db }) => {
    const rows = fixtureRows(db, "typing claim neighbors");
    for (let i = 0; i < 70; i++)
      await db.insert("session_participants", {
        conversation_id: f.ids.conversation_id,
        sender_conversation_id: await rows.conversation(f.ids.owner),
        rung: "drive",
        granted_by: f.ids.owner,
        revision: 1,
        updated_at: Date.now(),
      });
  });
  await f.owner.mutation(api.devices.setConversationOwner, {
    conversation_id: f.ids.conversation_id,
    owner_device_id: "other-device",
  });
  const typeRows = await f.t.run(async ({ db }) =>
    (await db.query("session_participants").collect()).filter(
      (row) => row.user_id === f.ids.viewer,
    ),
  );
  expect(typeRows).toMatchObject([{ user_id: f.ids.viewer }]);
  expect(typeRows[0]?.rung).toBeUndefined();
  expect(typeRows[0]?.device_id).toBeUndefined();
});

test("a nested child drops from typing targets when the parent rung falls below type", async () => {
  const f = await terminalTypingFixture();
  const machine = { api_token: f.token, device_id: deviceId };
  expect(await f.grant()).toBe(true);
  const childId = await f.t.run(async ({ db }) => {
    const rows = fixtureRows(db, "nested typing child");
    const cid = await rows.conversation(f.ids.owner, {
      team_id: f.ids.team,
      owner_device_id: deviceId,
      parent_conversation_id: f.ids.conversation_id,
    });
    await db.insert("session_participants", {
      conversation_id: cid,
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
    return cid;
  });
  expect(await f.t.query(typing.cliTypingTargets, machine)).toEqual(
    [f.ids.conversation_id, childId].sort(),
  );
  await f.owner.mutation(api.participants.lower, {
    conversation_id: f.ids.conversation_id,
    user_id: f.ids.viewer,
    rung: "drive",
  });
  expect(await f.t.query(typing.cliTypingTargets, machine)).toEqual([]);
});
