import { afterEach, expect, test } from "bun:test";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { asUser, serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import { canSendProductMessage } from "./pendingMessages";
import { ACTION_RUNG, participantLapseSettings } from "./lib/participant-rungs";

const LAPSE_VARIABLES = [
  "PARTICIPANT_DRIVE_IDLE_MS",
  "PARTICIPANT_TYPE_IDLE_MS",
  "SHARE_LINK_LIFETIME_MS",
] as const;

afterEach(() => {
  for (const name of LAPSE_VARIABLES) delete process.env[name];
});

async function world(fields: { agent_type?: string } = {}) {
  const t = serverTest();
  const ids = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "participants");
    const team = await rows.team();
    const owner = await rows.user({ name: "Owner" });
    const teammate = await rows.user({ name: "Teammate" });
    const guest = await rows.user({ name: "Guest" });
    const stranger = await rows.user({ name: "Stranger" });
    await rows.membership(owner, team, { visibility: "full" });
    await rows.membership(teammate, team);
    const conversation = await rows.conversation(owner, {
      team_id: team,
      is_private: false,
      share_token: "participant-link",
      owner_device_id: "participant-machine",
      ...fields,
    });
    await db.insert("share_redemptions", {
      conversation_id: conversation,
      user_id: guest,
      token: "participant-link",
      created_at: 1,
    });
    return { team, owner, teammate, guest, stranger, conversation };
  });
  const as = (user: Id<"users">) => asUser(t, user);
  const target = { conversation_id: ids.conversation };
  const mine = (user: Id<"users">) =>
    as(user).query(api.participants.mine, target);
  const canSend = (user: Id<"users">) =>
    t.run(async (ctx) =>
      canSendProductMessage(ctx, user, (await ctx.db.get(ids.conversation))!),
    );
  const send = (user: Id<"users">, id: string) =>
    as(user).mutation(api.pendingMessages.sendMessageV2, {
      ...target,
      command_id: id,
      client_id: id,
      content: "hello",
    });
  const change = (
    caller: Id<"users">,
    kind: "grant" | "lower",
    user_id: Id<"users">,
    rung: "view" | "suggest" | "drive" | "type",
  ) =>
    as(caller).mutation(api.participants[kind], { ...target, user_id, rung });
  return { t, ids, as, target, mine, canSend, send, change };
}

test("each action needs its rung on the ladder", () => {
  expect(ACTION_RUNG).toEqual({
    read: "view",
    watch_terminal: "view",
    suggest: "suggest",
    queue: "drive",
    steer: "drive",
    answer_routine_prompt: "drive",
    type: "type",
    interrupt: "owner",
    answer_permission_prompt: "owner",
    take_over: "owner",
    grant: "owner",
    stop: "owner",
  });
});

test("a teammate drives by default and a link viewer only views", async () => {
  const w = await world();
  expect(await w.mine(w.ids.owner)).toMatchObject({ rung: "owner" });
  expect(await w.mine(w.ids.teammate)).toEqual({
    rung: "drive",
    requested_rung: null,
    access: "team",
    set_by_owner: false,
  });
  expect(await w.mine(w.ids.guest)).toMatchObject({
    rung: "view",
    access: "shared",
  });
  expect(await w.canSend(w.ids.teammate)).toBe(true);
  expect(await w.canSend(w.ids.guest)).toBe(false);
  expect(await w.send(w.ids.teammate, "teammate-send")).toMatchObject({
    status: "acknowledged",
  });
  expect(await w.send(w.ids.guest, "guest-send")).toMatchObject({
    status: "rejected",
    rejection: { code: "FORBIDDEN" },
  });
});

test("one request and one grant raise a link viewer to Drive", async () => {
  const w = await world();
  const request = (user: Id<"users">, rung: "drive" | "view") =>
    w.as(user).mutation(api.participants.request, { ...w.target, rung });
  expect(await request(w.ids.guest, "view")).toEqual({
    status: "held",
    rung: "view",
  });
  expect(await request(w.ids.guest, "drive")).toEqual({
    status: "requested",
    rung: "view",
  });
  expect(await w.mine(w.ids.guest)).toMatchObject({ requested_rung: "drive" });
  expect(await w.canSend(w.ids.guest)).toBe(false);
  const requests = await w
    .as(w.ids.owner)
    .query(api.participants.requests, w.target);
  expect(requests).toMatchObject([
    { user_id: w.ids.guest, rung: null, requested_rung: "drive" },
  ]);
  expect(
    await w.as(w.ids.teammate).query(api.participants.requests, w.target),
  ).toEqual([]);

  expect(await w.change(w.ids.teammate, "grant", w.ids.guest, "drive")).toEqual(
    { status: "forbidden" },
  );
  expect(await w.change(w.ids.guest, "grant", w.ids.guest, "drive")).toEqual({
    status: "forbidden",
  });
  expect(await w.canSend(w.ids.guest)).toBe(false);

  expect(await w.change(w.ids.owner, "grant", w.ids.guest, "drive")).toEqual({
    status: "granted",
    rung: "drive",
  });
  expect(await w.mine(w.ids.guest)).toMatchObject({
    rung: "drive",
    requested_rung: null,
    set_by_owner: true,
  });
  expect(await w.send(w.ids.guest, "granted-send")).toMatchObject({
    status: "acknowledged",
  });
  const [row] = await w.t.run(({ db }) =>
    db.query("session_participants").collect(),
  );
  expect(row).toMatchObject({ granted_by: w.ids.owner, revision: 1 });
});

test("the owner refuses a request without changing the rung", async () => {
  const w = await world();
  await w
    .as(w.ids.guest)
    .mutation(api.participants.request, { ...w.target, rung: "drive" });
  expect(
    await w.as(w.ids.teammate).mutation(api.participants.refuse, {
      ...w.target,
      user_id: w.ids.guest,
    }),
  ).toEqual({ status: "forbidden" });
  expect(await w.mine(w.ids.guest)).toMatchObject({ requested_rung: "drive" });
  expect(
    await w.as(w.ids.owner).mutation(api.participants.refuse, {
      ...w.target,
      user_id: w.ids.guest,
    }),
  ).toEqual({ status: "refused", rung: "view" });
  expect(await w.mine(w.ids.guest)).toMatchObject({
    rung: "view",
    requested_rung: null,
  });
});

test("a lowered rung takes effect at once and ends the person's baton", async () => {
  const w = await world();
  await w.t.run(({ db }) =>
    db.insert("claims", {
      conversation_id: w.ids.conversation,
      kind: "steer",
      holder: w.ids.teammate,
      token: 3,
      lease_until: Date.now() + 30_000,
    }),
  );
  expect(await w.change(w.ids.owner, "lower", w.ids.teammate, "type")).toEqual({
    status: "forbidden",
  });
  expect(await w.change(w.ids.owner, "grant", w.ids.teammate, "view")).toEqual({
    status: "forbidden",
  });
  expect(await w.change(w.ids.teammate, "lower", w.ids.owner, "view")).toEqual({
    status: "forbidden",
  });
  expect(
    await w.change(w.ids.owner, "lower", w.ids.teammate, "suggest"),
  ).toEqual({ status: "lowered", rung: "suggest" });
  expect(await w.canSend(w.ids.teammate)).toBe(false);
  expect(await w.send(w.ids.teammate, "after-lower")).toMatchObject({
    status: "rejected",
  });
  const claim = await w.t.run(({ db }) => db.query("claims").unique());
  expect(claim?.holder).toBeUndefined();
  expect(claim?.lease_until).toBe(0);
});

test("a person without session access gets nothing whatever row exists", async () => {
  const w = await world();
  await w.t.run(({ db }) =>
    db.insert("session_participants", {
      conversation_id: w.ids.conversation,
      user_id: w.ids.stranger,
      rung: "type",
      granted_by: w.ids.owner,
      granted_at: 1,
      revision: 1,
      updated_at: 1,
    }),
  );
  expect(await w.mine(w.ids.stranger)).toEqual({
    rung: null,
    requested_rung: null,
    access: null,
    set_by_owner: false,
  });
  expect(await w.canSend(w.ids.stranger)).toBe(false);
  expect(
    await w
      .as(w.ids.stranger)
      .mutation(api.participants.request, { ...w.target, rung: "drive" }),
  ).toEqual({ status: "forbidden" });
  expect(await w.change(w.ids.owner, "grant", w.ids.stranger, "drive")).toEqual(
    { status: "forbidden" },
  );
  await w.t.run(({ db }) =>
    db.patch(w.ids.conversation, { is_private: true, share_token: undefined }),
  );
  expect(await w.mine(w.ids.teammate)).toMatchObject({ rung: null });
  expect(await w.canSend(w.ids.teammate)).toBe(false);
});

test("only the machine owner grants Type, and only to a teammate", async () => {
  const w = await world();
  expect(await w.change(w.ids.owner, "grant", w.ids.guest, "type")).toEqual({
    status: "forbidden",
  });
  expect(await w.change(w.ids.owner, "grant", w.ids.teammate, "type")).toEqual({
    status: "granted",
    rung: "type",
  });
  const [row] = await w.t.run(({ db }) =>
    db.query("session_participants").collect(),
  );
  expect(row?.membership).toBeDefined();
  expect(row?.grantor_membership).toBeDefined();
  expect(row?.device_id).toBe("participant-machine");
});

test("a hosted session takes input from its owner only", async () => {
  const w = await world({ agent_type: "codecast" });
  expect(await w.mine(w.ids.teammate)).toMatchObject({ rung: "suggest" });
  expect(await w.canSend(w.ids.teammate)).toBe(false);
  expect(await w.canSend(w.ids.owner)).toBe(true);
  expect(await w.change(w.ids.owner, "grant", w.ids.teammate, "drive")).toEqual(
    { status: "forbidden" },
  );
});

test("interrupt is an Owner action", async () => {
  const w = await world();
  expect(await w.change(w.ids.owner, "grant", w.ids.teammate, "type")).toEqual({
    status: "granted",
    rung: "type",
  });
  await expect(
    w
      .as(w.ids.teammate)
      .mutation(api.sessionRestart.sendEscapeToSession, w.target),
  ).rejects.toThrow("Not authorized");
  await w
    .as(w.ids.owner)
    .mutation(api.sessionRestart.sendEscapeToSession, w.target);
  const commands = await w.t.run(({ db }) =>
    db.query("daemon_commands").collect(),
  );
  expect(commands.map((row) => row.command)).toEqual(["escape"]);
});

test("idle lapse times are server settings with defaults", () => {
  expect(participantLapseSettings()).toEqual({
    driveIdleMs: 15 * 60_000,
    typeIdleMs: 15 * 60_000,
    shareLinkMs: 7 * 24 * 60 * 60_000,
  });
  process.env.PARTICIPANT_DRIVE_IDLE_MS = "60000";
  process.env.PARTICIPANT_TYPE_IDLE_MS = "not a number";
  expect(participantLapseSettings()).toMatchObject({
    driveIdleMs: 60_000,
    typeIdleMs: 15 * 60_000,
  });
});
