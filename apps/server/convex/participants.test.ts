import { afterEach, expect, jest, test } from "bun:test";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import {
  asUser,
  scheduledJobs,
  serverTest,
} from "../test-helpers/database.testkit";
import { fixtureRows, type NewRow } from "../test-helpers/rows.testkit";
import { canSendProductMessage } from "./pendingMessages";
import {
  ACTION_RUNG,
  participantLapseSettings,
} from "./lib/participant-rungs.rules";

const LAPSE_VARIABLES = [
  "PARTICIPANT_DRIVE_IDLE_MS",
  "PARTICIPANT_TYPE_IDLE_MS",
  "SHARE_LINK_LIFETIME_MS",
] as const;

afterEach(() => {
  jest.useRealTimers();
  for (const name of LAPSE_VARIABLES) delete process.env[name];
});

async function world(
  fields: Partial<Pick<NewRow<"conversations">, "agent_type">> = {},
) {
  const t = serverTest();
  const ids = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "participants");
    const team = await rows.team();
    const owner = await rows.user({ name: "Owner" });
    const teammate = await rows.user({ name: "Teammate" });
    const guest = await rows.user({ name: "Guest" });
    const stranger = await rows.user({ name: "Stranger" });
    const duplicate = await rows.user({ name: "Duplicate" });
    await rows.membership(owner, team, { visibility: "full", role: "admin" });
    await rows.membership(teammate, team);
    await rows.membership(duplicate, team);
    const conversation = await rows.ownedConversation(owner, {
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
      used_at: 1,
    });
    return { team, owner, teammate, guest, stranger, duplicate, conversation };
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
    kind === "grant"
      ? as(caller).mutation(api.participants.grant, {
          ...target,
          user_id,
          rung,
          requested_at: null,
        })
      : as(caller).mutation(api.participants.lower, {
          ...target,
          user_id,
          rung,
        });
  return { t, ids, as, target, mine, canSend, send, change };
}

test("each action needs its rung on the ladder", () => {
  expect(ACTION_RUNG).toEqual({
    read: "view",
    watch_terminal: "type",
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
    can_request_drive: true,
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
  const ask = () =>
    w
      .as(w.ids.guest)
      .mutation(api.participants.request, { ...w.target, rung: "drive" });
  const refuse = (caller: Id<"users">, requested_at: number) =>
    w.as(caller).mutation(api.participants.refuse, {
      ...w.target,
      user_id: w.ids.guest,
      requested_at,
    });
  jest.useFakeTimers({ now: 1_000 });
  await ask();
  const [first] = await w
    .as(w.ids.owner)
    .query(api.participants.requests, w.target);
  expect(await refuse(w.ids.teammate, first!.requested_at!)).toEqual({
    status: "forbidden",
  });
  expect(await w.mine(w.ids.guest)).toMatchObject({ requested_rung: "drive" });
  expect(await refuse(w.ids.owner, first!.requested_at!)).toEqual({
    status: "refused",
    rung: "view",
  });
  expect(await w.mine(w.ids.guest)).toMatchObject({
    rung: "view",
    requested_rung: null,
  });
  jest.setSystemTime(2_000);
  await ask();
  expect(await refuse(w.ids.owner, first!.requested_at!)).toEqual({
    status: "stale",
    rung: "view",
  });
  expect(await w.mine(w.ids.guest)).toMatchObject({ requested_rung: "drive" });
});

test("a request reaches the owner as one Needs you notification tied to the row", async () => {
  const w = await world();
  await w.t.run(({ db }) =>
    db.patch(w.ids.owner, {
      push_token: "owner-token",
      notifications_enabled: true,
    }),
  );
  const ask = () =>
    w
      .as(w.ids.guest)
      .mutation(api.participants.request, { ...w.target, rung: "drive" });
  await ask();
  await ask();
  const [row] = await w.t.run(({ db }) =>
    db.query("session_participants").collect(),
  );
  const notes = await w.t.run(({ db }) => db.query("notifications").collect());
  expect(notes).toMatchObject([
    {
      recipient_user_id: w.ids.owner,
      type: "needs_you",
      actor_user_id: w.ids.guest,
      conversation_id: w.ids.conversation,
      participant_id: row!._id,
    },
  ]);
  const pushes = await w.t.run(({ db }) => db.query("push_outbox").collect());
  expect(pushes).toMatchObject([
    {
      user_id: w.ids.owner,
      data: {
        conversationId: w.ids.conversation,
        participantId: row!._id,
        participantRequestedAt: row!.requested_at,
      },
    },
  ]);
});

test("a grant that answers a request applies only to that open request", async () => {
  const w = await world();
  const grant = (
    requested_at: number | null,
    rung: "drive" | "suggest" = "drive",
  ) =>
    w.as(w.ids.owner).mutation(api.participants.grant, {
      ...w.target,
      user_id: w.ids.guest,
      rung,
      requested_at,
    });
  jest.useFakeTimers({ now: 1_000 });
  await w
    .as(w.ids.guest)
    .mutation(api.participants.request, { ...w.target, rung: "drive" });
  expect(await grant(999)).toEqual({ status: "stale", rung: "view" });
  expect(await grant(1_000, "suggest")).toEqual({
    status: "stale",
    rung: "view",
  });
  await w.as(w.ids.owner).mutation(api.participants.refuse, {
    ...w.target,
    user_id: w.ids.guest,
    requested_at: 1_000,
  });
  expect(await grant(1_000)).toEqual({ status: "stale", rung: "view" });
  expect(await w.mine(w.ids.guest)).toMatchObject({ rung: "view" });
  jest.setSystemTime(2_000);
  await w
    .as(w.ids.guest)
    .mutation(api.participants.request, { ...w.target, rung: "drive" });
  expect(await grant(1_000)).toEqual({ status: "stale", rung: "view" });
  expect(await w.mine(w.ids.guest)).toMatchObject({ requested_rung: "drive" });
  expect(await grant(2_000)).toEqual({ status: "granted", rung: "drive" });
  const notes = await w.t.run(({ db }) => db.query("notifications").collect());
  expect(notes.map((note) => note.participant_requested_at)).toEqual([
    1_000, 2_000,
  ]);
});

test("a refused request on the default rung still comes back as a settled row", async () => {
  const w = await world();
  jest.useFakeTimers({ now: 1_000 });
  await w
    .as(w.ids.guest)
    .mutation(api.participants.request, { ...w.target, rung: "drive" });
  await w.as(w.ids.owner).mutation(api.participants.refuse, {
    ...w.target,
    user_id: w.ids.guest,
    requested_at: 1_000,
  });
  expect(
    await w.as(w.ids.owner).query(api.participants.requests, w.target),
  ).toMatchObject([
    {
      user_id: w.ids.guest,
      rung: null,
      requested_rung: null,
      requested_at: null,
    },
  ]);
});

test("granting the rung a person holds by default writes nothing", async () => {
  const w = await world();
  expect(await w.change(w.ids.owner, "grant", w.ids.guest, "view")).toEqual({
    status: "granted",
    rung: "view",
  });
  expect(await w.mine(w.ids.guest)).toMatchObject({ set_by_owner: false });
  expect(
    await w.t.run(({ db }) => db.query("session_participants").collect()),
  ).toEqual([]);
});

test("a repeated grant of the held rung writes nothing", async () => {
  const w = await world();
  await w.change(w.ids.owner, "grant", w.ids.guest, "drive");
  expect(await w.change(w.ids.owner, "grant", w.ids.guest, "drive")).toEqual({
    status: "granted",
    rung: "drive",
  });
  const [row] = await w.t.run(({ db }) =>
    db.query("session_participants").collect(),
  );
  expect(row).toMatchObject({ rung: "drive", revision: 1 });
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
    can_request_drive: false,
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

test("interrupt needs steer standing", async () => {
  const w = await world();
  await w.change(w.ids.owner, "lower", w.ids.teammate, "view");
  await expect(
    w
      .as(w.ids.teammate)
      .mutation(api.sessionRestart.sendEscapeToSession, w.target),
  ).rejects.toThrow("Not authorized");
  await w.change(w.ids.owner, "grant", w.ids.teammate, "drive");
  await w
    .as(w.ids.teammate)
    .mutation(api.sessionRestart.sendEscapeToSession, w.target);
  await expect(
    w.as(w.ids.teammate).mutation(api.sessionRestart.sendKeysToSession, {
      ...w.target,
      keys: "text",
    }),
  ).rejects.toThrow("Not authorized");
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

test("an account merge keeps the lower rung and never moves a Type rung", async () => {
  const w = await world();
  const merge = (from: Id<"users">, to: Id<"users">) =>
    w.t.mutation(internal.admin_mergeUser.mergeDuplicateUser, {
      from_user_id: from,
      to_user_id: to,
      dry_run: false,
    });
  const rows = () =>
    w.t.run(({ db }) => db.query("session_participants").collect());

  expect(
    await w.change(w.ids.owner, "lower", w.ids.duplicate, "suggest"),
  ).toMatchObject({ status: "lowered" });
  await merge(w.ids.duplicate, w.ids.teammate);
  expect(await w.mine(w.ids.teammate)).toMatchObject({ rung: "suggest" });
  expect((await rows()).map((row) => row.user_id)).toEqual([w.ids.teammate]);

  expect(
    await w.change(w.ids.owner, "lower", w.ids.teammate, "view"),
  ).toMatchObject({ status: "lowered" });
  await merge(w.ids.teammate, w.ids.owner);
  expect(await rows()).toEqual([]);
});

test("an account merge drops a Type rung instead of moving it", async () => {
  const w = await world();
  expect(
    await w.change(w.ids.owner, "grant", w.ids.duplicate, "type"),
  ).toMatchObject({ status: "granted" });
  await w.t.mutation(internal.admin_mergeUser.mergeDuplicateUser, {
    from_user_id: w.ids.duplicate,
    to_user_id: w.ids.teammate,
    dry_run: false,
  });
  expect(await w.mine(w.ids.teammate)).toMatchObject({
    rung: "drive",
    set_by_owner: false,
  });
  expect(
    await w.t.run(({ db }) => db.query("session_participants").collect()),
  ).toEqual([]);
});

test("lower refuses the current rung, so it cannot wipe a Type rung's pins", async () => {
  const w = await world();
  expect(await w.change(w.ids.owner, "lower", w.ids.teammate, "drive")).toEqual(
    { status: "forbidden" },
  );
  expect(await w.change(w.ids.owner, "grant", w.ids.teammate, "type")).toEqual({
    status: "granted",
    rung: "type",
  });
  expect(await w.change(w.ids.owner, "lower", w.ids.teammate, "type")).toEqual({
    status: "forbidden",
  });
  const [row] = await w.t.run(({ db }) =>
    db.query("session_participants").collect(),
  );
  expect(row).toMatchObject({ rung: "type", device_id: "participant-machine" });
  expect(row?.membership).toBeDefined();
});

test("an assigned owner sees the requests they are notified about", async () => {
  const w = await world();
  await w
    .as(w.ids.guest)
    .mutation(api.participants.request, { ...w.target, rung: "drive" });
  expect(
    await w.as(w.ids.duplicate).query(api.participants.requests, w.target),
  ).toEqual([]);
  await w.t.run(({ db }) =>
    db.insert("session_owners", {
      conversation_id: w.ids.conversation,
      user_id: w.ids.duplicate,
      added_by: w.ids.owner,
      added_at: 1,
    }),
  );
  expect(
    await w.as(w.ids.duplicate).query(api.participants.requests, w.target),
  ).toMatchObject([{ user_id: w.ids.guest, requested_rung: "drive" }]);
});

test("a request for a rung that cannot be granted is refused", async () => {
  const hosted = await world({ agent_type: "codecast" });
  expect(await hosted.mine(hosted.ids.teammate)).toMatchObject({
    can_request_drive: false,
  });
  expect(
    await hosted
      .as(hosted.ids.teammate)
      .mutation(api.participants.request, { ...hosted.target, rung: "drive" }),
  ).toEqual({ status: "forbidden" });
  const w = await world();
  expect(await w.mine(w.ids.guest)).toMatchObject({ can_request_drive: true });
  expect(
    await w
      .as(w.ids.guest)
      .mutation(api.participants.request, { ...w.target, rung: "type" }),
  ).toEqual({ status: "forbidden" });
  expect(
    await w
      .as(w.ids.teammate)
      .mutation(api.participants.request, { ...w.target, rung: "type" }),
  ).toMatchObject({ status: "requested" });
});

test("leaving the team ends the person's baton and rows in the same write", async () => {
  const w = await world();
  await w.t.run(({ db }) =>
    db.insert("claims", {
      conversation_id: w.ids.conversation,
      kind: "steer",
      holder: w.ids.teammate,
      token: 2,
      lease_until: Date.now() + 30_000,
    }),
  );
  await w.t.run(({ db }) =>
    db.insert("session_participants", {
      conversation_id: w.ids.conversation,
      user_id: w.ids.teammate,
      requested_rung: "type",
      revision: 0,
      updated_at: Date.now(),
    }),
  );
  const other = await w.t.run(({ db }) =>
    fixtureRows(db, "participants second session").ownedConversation(
      w.ids.owner,
      {
        team_id: w.ids.team,
        is_private: false,
      },
    ),
  );
  await w.t.run(({ db }) =>
    db.insert("claims", {
      conversation_id: other,
      kind: "steer",
      holder: w.ids.teammate,
      token: 1,
      lease_until: Date.now() + 30_000,
    }),
  );
  await w.as(w.ids.owner).mutation(api.teams.removeFromTeam, {
    team_id: w.ids.team,
    user_id: w.ids.teammate,
  });
  const state = await w.t.run(async ({ db }) => ({
    claims: (await db.query("claims").collect()).map(
      (row) => row.holder ?? null,
    ),
    rows: await db.query("session_participants").collect(),
    jobs: (await db.system.query("_scheduled_functions").collect()).filter(
      (job) => job.name.includes("purgeTeamMemberRows"),
    ),
  }));
  expect(state.claims).toEqual([null, null]);
  expect(state.rows).toEqual([]);
  expect(state.jobs).toEqual([]);
});

test("a team purge never deletes a row written after the person left", async () => {
  const w = await world();
  const removedAt = Date.now();
  await w.t.run(({ db }) =>
    db.insert("session_participants", {
      conversation_id: w.ids.conversation,
      user_id: w.ids.teammate,
      rung: "suggest",
      granted_by: w.ids.owner,
      granted_at: removedAt + 1,
      revision: 1,
      updated_at: removedAt + 1,
    }),
  );
  await w.t.mutation(internal.participants.purgeTeamMemberRows, {
    team_id: w.ids.team,
    user_id: w.ids.teammate,
    phase: "person",
    cursor: null,
    cutoff: removedAt,
  });
  expect(
    await w.t.run(({ db }) => db.query("session_participants").collect()),
  ).toHaveLength(1);
});

test("deleting a former co-owner keeps their lowerings and ends their grants", async () => {
  const w = await world();
  await w.t.run(({ db }) =>
    db.insert("session_owners", {
      conversation_id: w.ids.conversation,
      user_id: w.ids.duplicate,
      added_by: w.ids.owner,
      added_at: 1,
    }),
  );
  expect(
    await w.change(w.ids.duplicate, "lower", w.ids.teammate, "view"),
  ).toMatchObject({ status: "lowered" });
  expect(
    await w.change(w.ids.duplicate, "grant", w.ids.guest, "drive"),
  ).toEqual({ status: "granted", rung: "drive" });
  await w.t.run(({ db }) =>
    db.insert("claims", {
      conversation_id: w.ids.conversation,
      kind: "steer",
      holder: w.ids.guest,
      token: 4,
      lease_until: Date.now() + 30_000,
    }),
  );
  await w.t.mutation(internal.accountDelete.purgeAccount, {
    user_id: w.ids.duplicate,
  });
  expect(await w.mine(w.ids.teammate)).toMatchObject({ rung: "view" });
  expect(await w.canSend(w.ids.teammate)).toBe(false);
  expect(await w.canSend(w.ids.guest)).toBe(false);
  const state = await w.t.run(async ({ db }) => ({
    rows: await db.query("session_participants").collect(),
    claim: await db.query("claims").unique(),
  }));
  expect(state.rows).toMatchObject([{ user_id: w.ids.teammate, rung: "view" }]);
  expect(state.rows[0]?.granted_by).toBeUndefined();
  expect(state.claim?.holder).toBeUndefined();
});

test("leaving the team ends steer claims behind two pages of task claims", async () => {
  jest.useFakeTimers();
  const w = await world();
  const steerClaim = await w.t.run(async ({ db }) => {
    for (let i = 0; i < 200; i++)
      await db.insert("claims", {
        kind: "task",
        holder: w.ids.teammate,
        token: 1,
        lease_until: Date.now() + 60_000,
      });
    return db.insert("claims", {
      conversation_id: w.ids.conversation,
      kind: "steer",
      holder: w.ids.teammate,
      token: 1,
      lease_until: Date.now() + 30_000,
    });
  });
  await w.as(w.ids.owner).mutation(api.teams.removeFromTeam, {
    team_id: w.ids.team,
    user_id: w.ids.teammate,
  });
  const cleanup = internal.participants.endTeamMemberClaims;
  const initialJobs = await scheduledJobs(w.t, cleanup);
  expect(initialJobs.map((job) => job.state.kind)).toEqual(["pending"]);

  jest.runOnlyPendingTimers();
  await w.t.finishInProgressScheduledFunctions();
  const jobsAfterFirstPage = await scheduledJobs(w.t, cleanup);
  expect(jobsAfterFirstPage.map((job) => job.state.kind)).toEqual([
    "success",
    "pending",
  ]);
  expect(jobsAfterFirstPage[1]!.args[0].after).toBeGreaterThan(
    initialJobs[0]!.args[0].after,
  );

  jest.runOnlyPendingTimers();
  await w.t.finishInProgressScheduledFunctions();
  const finalJobs = await scheduledJobs(w.t, cleanup);
  expect(finalJobs.map((job) => job.state.kind)).toEqual([
    "success",
    "success",
  ]);
  const steer = await w.t.run(({ db }) => db.get(steerClaim));
  expect(steer).toMatchObject({ lease_until: 0 });
  expect(steer?.holder).toBeUndefined();
});

test("lowering a runner's membership visibility revokes a teammate's steer claim", async () => {
  const w = await world();
  const claim = await w.t.run(({ db }) =>
    db.insert("claims", {
      conversation_id: w.ids.conversation,
      kind: "steer",
      holder: w.ids.teammate,
      token: 1,
      lease_until: Date.now() + 30_000,
    }),
  );
  expect(await w.mine(w.ids.teammate)).toMatchObject({ rung: "drive" });
  await w.as(w.ids.owner).mutation(api.teams.setTeamVisibility, {
    team_id: w.ids.team,
    visibility: "summary",
  });
  expect(await w.mine(w.ids.teammate)).toMatchObject({ rung: null });
  expect((await w.t.run(({ db }) => db.get(claim)))?.holder).toBeUndefined();
});
