import { fenceOwnedConversation } from "../test-helpers/fenced-conversation.testkit";
import { afterEach, expect, jest, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { api, internal } from "./_generated/api";
import crons from "./crons";
import type { Id } from "./_generated/dataModel";
import { asUser, serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";
import { clearClaim } from "./lib/claims";
import { endExecutionRun } from "./lib/edge/runEvents";
import { convertTurnBaton } from "./lib/starter-baton-claim.state";
import { deleteTerminalViewer } from "./lib/terminalWatchRows";
import { EXECUTION_PROTOCOL_CAPABILITIES } from "./executionBindings";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const START = 1_000_000_000;
const LINK = "lapse-link";
const SETTINGS = [
  "PARTICIPANT_DRIVE_IDLE_MS",
  "PARTICIPANT_TYPE_IDLE_MS",
  "SHARE_LINK_LIFETIME_MS",
] as const;

afterEach(() => {
  jest.useRealTimers();
  for (const name of SETTINGS) delete process.env[name];
});

async function world() {
  jest.useFakeTimers({ now: START });
  const t = serverTest();
  const ids = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "participant-lapse");
    const team = await rows.team();
    const owner = await rows.user({ name: "Owner" });
    const teammate = await rows.user({ name: "Teammate" });
    const guest = await rows.user({ name: "Guest" });
    await rows.membership(owner, team, { visibility: "full", role: "admin" });
    await rows.membership(teammate, team);
    const conversation = await rows.conversation(owner, {
      team_id: team,
      is_private: false,
      share_token: LINK,
      owner_device_id: "lapse-machine",
    });
    await db.insert("share_redemptions", {
      conversation_id: conversation,
      user_id: guest,
      token: LINK,
      used_at: START,
    });
    return { owner, teammate, guest, conversation };
  });
  const target = { conversation_id: ids.conversation };
  const as = (user: Id<"users">) => asUser(t, user);
  const mine = async (user: Id<"users">) =>
    (await as(user).query(api.participants.mine, target)).rung;
  const grant = (user_id: Id<"users">, rung: "drive" | "type") =>
    as(ids.owner).mutation(api.participants.grant, {
      ...target,
      user_id,
      rung,
      requested_at: null,
    });
  const at = (ms: number) => jest.setSystemTime(START + ms);
  const sweep = () => t.mutation(internal.participantLapse.sweep, {});
  const row = (user: Id<"users">) =>
    t.run(({ db }) =>
      db
        .query("session_participants")
        .withIndex("by_conversation_user", (q) =>
          q.eq("conversation_id", ids.conversation).eq("user_id", user),
        )
        .unique(),
    );
  const run = () =>
    t.run(async ({ db }) => {
      const owner = ids.owner;
      const conversation = ids.conversation;
      await db.insert("conversation_execution_heads", {
        conversation_id: conversation,
        owner_user_id: owner,
        protocol_state: "fenced",
        protocol_version: 1,
        current_epoch: 1,
        admission_epoch: 1,
        next_conversation_sequence: 1,
        next_nonterminal_sequence: 1,
        created_at: START,
        updated_at: START,
      });
      const binding = await db.insert("execution_bindings", {
        conversation_id: conversation,
        epoch: 1,
        owner_user_id: owner,
        owner_device_id: "lapse-machine",
        daemon_boot_id: "lapse-boot",
        requested_agent: "codex",
        transport: "app-server",
        project_path: "/fixture",
        configuration_revision: 1,
        protocol_version: 1,
        required_capabilities: [...EXECUTION_PROTOCOL_CAPABILITIES],
        capabilities: [...EXECUTION_PROTOCOL_CAPABILITIES],
        operation_id: "operation",
        handle: "handle",
        state: "ready",
        actual_agent: "codex",
        runtime_id: "runtime",
        applied_configuration_revision: 1,
        created_at: START,
        updated_at: START,
      });
      const lease = await db.insert("run_leases", {
        conversation_id: conversation,
        owner_user_id: owner,
        binding_id: binding,
        claim_id: "lapse-lease",
        boot: "lapse-boot",
        fencing_token: "fence",
        expires_at: START + DAY,
        retain_until: START + DAY,
      });
      return { binding, lease };
    });
  const turn = (binding: Id<"execution_bindings">, starter: Id<"users">) =>
    t.run(({ db }) =>
      db.insert("run_turn_projections", {
        conversation_id: ids.conversation,
        owner_user_id: ids.owner,
        binding_id: binding,
        run: 1,
        status: "active",
        turn_ids: ["turn-1"],
        open_turn: {
          id: "turn-1",
          prompt_ids: [],
          starter: { kind: "person", id: String(starter) },
        },
        received_at: START,
      }),
    );
  return { t, ids, target, as, mine, grant, at, sweep, row, run, turn };
}

test("the lapse check runs every minute", () => {
  expect(crons.crons["lapse idle drive and type rungs"]).toMatchObject({
    name: getFunctionName(internal.participantLapse.sweep),
    schedule: { type: "interval", minutes: 1 },
  });
});

test("an idle Drive rung falls back to the default rung and ends the baton", async () => {
  const w = await world();
  expect(await w.grant(w.ids.guest, "drive")).toMatchObject({
    status: "granted",
  });
  await w.t.run(({ db }) =>
    db.insert("claims", {
      conversation_id: w.ids.conversation,
      kind: "steer",
      holder: w.ids.guest,
      token: 1,
      lease_until: START + 16 * MINUTE,
    }),
  );
  w.at(15 * MINUTE + 1);
  await w.sweep();
  expect(await w.mine(w.ids.guest)).toBe("drive");
  w.at(31 * MINUTE);
  await w.sweep();
  expect(await w.mine(w.ids.guest)).toBe("drive");
  w.at(31 * MINUTE + 1);
  await w.sweep();
  expect(await w.mine(w.ids.guest)).toBe("view");
  const lapsed = await w.row(w.ids.guest);
  expect([lapsed?.rung, lapsed?.granted_by, lapsed?.revision]).toEqual([
    undefined,
    undefined,
    2,
  ]);
  const claim = await w.t.run(({ db }) => db.query("claims").unique());
  expect(claim?.holder).toBeUndefined();
});

test("a sent message keeps a Drive rung for one more idle time", async () => {
  const w = await world();
  await w.t.run(({ db }) => fenceOwnedConversation(db, w.ids.conversation));
  await w.grant(w.ids.guest, "drive");
  w.at(10 * MINUTE);
  expect(
    await w.as(w.ids.guest).mutation(api.pendingMessages.sendMessageV2, {
      ...w.target,
      command_id: "lapse-send",
      client_id: "lapse-send",
      content: "still here",
    }),
  ).toMatchObject({ status: "acknowledged" });
  w.at(20 * MINUTE);
  await w.sweep();
  expect(await w.mine(w.ids.guest)).toBe("drive");
  expect((await w.row(w.ids.guest))?.active_at).toBe(START + 10 * MINUTE);
  w.at(25 * MINUTE + 1);
  await w.sweep();
  expect(await w.mine(w.ids.guest)).toBe("view");
});

test("an idle Type rung falls back to Drive, and the end of a terminal lease counts as activity", async () => {
  const w = await world();
  expect(await w.grant(w.ids.teammate, "type")).toMatchObject({
    status: "granted",
    rung: "type",
  });
  const participant = (await w.row(w.ids.teammate))!._id;
  w.at(10 * MINUTE);
  await w.t.run(async (ctx) => {
    const rows = fixtureRows(ctx.db, "participant-lapse-pane");
    const id = await ctx.db.insert("claims", {
      conversation_id: w.ids.conversation,
      kind: "terminal",
      holder: w.ids.teammate,
      token: 1,
      lease_until: START + 10 * MINUTE + 20_000,
      terminal: {
        device: await rows.device(w.ids.owner),
        session: await rows.session(w.ids.owner),
        target: "lapse-pane",
        agent_started_at: START,
        participant,
        open: true,
        sequence: 1,
      },
    });
    await clearClaim(ctx, (await ctx.db.get(id))!);
  });
  expect((await w.row(w.ids.teammate))?.active_at).toBe(START + 10 * MINUTE);
  w.at(20 * MINUTE);
  await w.sweep();
  expect(await w.mine(w.ids.teammate)).toBe("type");
  w.at(25 * MINUTE + 1);
  await w.sweep();
  expect(await w.mine(w.ids.teammate)).toBe("drive");
  const lapsed = await w.row(w.ids.teammate);
  expect([lapsed?.rung, lapsed?.membership, lapsed?.device_id]).toEqual([
    undefined,
    undefined,
    undefined,
  ]);
});

test("the idle times come from the server configuration", async () => {
  process.env.PARTICIPANT_DRIVE_IDLE_MS = String(MINUTE);
  process.env.PARTICIPANT_TYPE_IDLE_MS = String(2 * MINUTE);
  const w = await world();
  await w.grant(w.ids.guest, "drive");
  await w.grant(w.ids.teammate, "type");
  w.at(MINUTE + 1);
  await w.sweep();
  expect(await w.mine(w.ids.guest)).toBe("view");
  expect(await w.mine(w.ids.teammate)).toBe("type");
  w.at(2 * MINUTE + 1);
  await w.sweep();
  expect(await w.mine(w.ids.teammate)).toBe("drive");
});

test("a share link expires after seven days without use", async () => {
  const w = await world();
  expect(await w.mine(w.ids.guest)).toBe("view");
  w.at(6 * DAY);
  expect(
    await w.as(w.ids.guest).mutation(api.conversationSharing.redeemShareToken, {
      share_token: LINK,
    }),
  ).toEqual({ conversation_id: w.ids.conversation });
  w.at(13 * DAY - 1);
  expect(await w.mine(w.ids.guest)).toBe("view");
  expect(
    await w
      .as(w.ids.guest)
      .query(api.conversationSharing.getSharedConversationMeta, {
        share_token: LINK,
      }),
  ).toMatchObject({ conversation_id: w.ids.conversation });
  w.at(13 * DAY);
  expect(await w.mine(w.ids.guest)).toBeNull();
  expect(
    await w
      .as(w.ids.guest)
      .query(api.conversationSharing.getSharedConversationMeta, {
        share_token: LINK,
      }),
  ).toBeNull();
  expect(
    await w.as(w.ids.guest).mutation(api.conversationSharing.redeemShareToken, {
      share_token: LINK,
    }),
  ).toBeNull();
  const fresh = await w
    .as(w.ids.owner)
    .mutation(api.conversationSharing.generateShareLink, w.target);
  expect(fresh).not.toBe(LINK);
});

test("the share link lifetime comes from the server configuration", async () => {
  process.env.SHARE_LINK_LIFETIME_MS = String(DAY);
  const w = await world();
  w.at(DAY - 1);
  expect(await w.mine(w.ids.guest)).toBe("view");
  w.at(DAY);
  expect(await w.mine(w.ids.guest)).toBeNull();
});

test("an open turn the person started keeps their Drive rung until the baton converts", async () => {
  const w = await world();
  await w.grant(w.ids.guest, "drive");
  const { binding } = await w.run();
  const projection = await w.turn(binding, w.ids.guest);
  w.at(40 * MINUTE);
  await w.sweep();
  expect(await w.mine(w.ids.guest)).toBe("drive");
  await w.t.run(async ({ db }) => {
    const row = (await db.get(projection))!;
    await db.patch(projection, {
      open_turn: { ...row.open_turn!, baton_converted: true },
    });
  });
  w.at(56 * MINUTE);
  await w.sweep();
  expect(await w.mine(w.ids.guest)).toBe("view");
});

test("an answer to a routine prompt counts as Drive activity", async () => {
  const w = await world();
  await w.grant(w.ids.guest, "drive");
  const { lease } = await w.run();
  w.at(10 * MINUTE);
  await w.t.run(({ db }) =>
    db.insert("edge_prompt_answers", {
      conversation_id: w.ids.conversation,
      owner_user_id: w.ids.owner,
      actor_user_id: String(w.ids.guest),
      device_id: "lapse-machine",
      boot: "lapse-boot",
      run: 1,
      lease_id: lease,
      turn_id: "turn-1",
      prompt_id: "prompt-1",
      request_key: "prompt-1",
      prompt_digest: `sha256:${"0".repeat(64)}`,
      answer: { type: "option", option_id: "yes" },
    }),
  );
  w.at(20 * MINUTE);
  await w.sweep();
  expect(await w.mine(w.ids.guest)).toBe("drive");
  w.at(25 * MINUTE + 1);
  await w.sweep();
  expect(await w.mine(w.ids.guest)).toBe("view");
});

test("a live terminal watch keeps a Type rung, and its end starts the idle time", async () => {
  const w = await world();
  await w.grant(w.ids.teammate, "type");
  await w.t.run(async ({ db }) => {
    const rows = fixtureRows(db, "participant-lapse-watch");
    const team = (await db.get(w.ids.conversation))!.team_id!;
    const share = await db.insert("terminal_watch_shares", {
      conversation_id: w.ids.conversation,
      team_id: team,
      owner_id: w.ids.owner,
      device: await rows.device(w.ids.owner),
      session: await rows.session(w.ids.owner),
      session_id: "lapse-session",
      target: "lapse-pane",
    });
    await db.insert("terminal_watch_viewers", {
      share,
      user_id: w.ids.teammate,
      expires_at: START + 30 * MINUTE,
      revoked: false,
    });
  });
  w.at(29 * MINUTE);
  await w.sweep();
  expect(await w.mine(w.ids.teammate)).toBe("type");
  w.at(45 * MINUTE + 1);
  await w.sweep();
  expect(await w.mine(w.ids.teammate)).toBe("drive");
});

test("a send counts however many other sends came after it", async () => {
  const w = await world();
  await w.t.run(({ db }) => fenceOwnedConversation(db, w.ids.conversation));
  await w.grant(w.ids.guest, "drive");
  w.at(10 * MINUTE);
  await w.as(w.ids.guest).mutation(api.pendingMessages.sendMessageV2, {
    ...w.target,
    command_id: "lapse-early",
    client_id: "lapse-early",
    content: "mine",
  });
  await w.t.run(async ({ db }) => {
    for (let i = 0; i < 80; i++)
      await db.insert("pending_messages", {
        conversation_id: w.ids.conversation,
        from_user_id: w.ids.owner,
        owner_user_id: w.ids.owner,
        content: `owner ${i}`,
        status: "pending",
        created_at: START + 11 * MINUTE + i,
        retry_count: 0,
        client_id: `owner-${i}`,
      });
  });
  w.at(20 * MINUTE);
  await w.sweep();
  expect(await w.mine(w.ids.guest)).toBe("drive");
});

test("the newest prompt answer counts, whatever its turn and prompt ids", async () => {
  const w = await world();
  await w.grant(w.ids.guest, "drive");
  const { lease } = await w.run();
  const answer = (actor: Id<"users">, turn: string) =>
    w.t.run(({ db }) =>
      db.insert("edge_prompt_answers", {
        conversation_id: w.ids.conversation,
        owner_user_id: w.ids.owner,
        actor_user_id: String(actor),
        device_id: "lapse-machine",
        boot: "lapse-boot",
        run: 1,
        lease_id: lease,
        turn_id: turn,
        prompt_id: "prompt",
        request_key: turn,
        prompt_digest: `sha256:${"0".repeat(64)}`,
        answer: { type: "option", option_id: "yes" },
      }),
    );
  w.at(MINUTE);
  for (let i = 0; i < 40; i++) await answer(w.ids.owner, `z-${i}`);
  w.at(10 * MINUTE);
  await answer(w.ids.guest, "a-turn");
  w.at(20 * MINUTE);
  await w.sweep();
  expect(await w.mine(w.ids.guest)).toBe("drive");
});

test("the end of a turn the person started starts the idle time", async () => {
  const w = await world();
  await w.grant(w.ids.guest, "drive");
  const { binding } = await w.run();
  await w.turn(binding, w.ids.guest);
  w.at(16 * MINUTE);
  await w.sweep();
  w.at(20 * MINUTE);
  await w.t.run(async (ctx) =>
    endExecutionRun(
      ctx,
      w.ids.conversation,
      (await ctx.db.get(binding))!.epoch,
      "fixture ended",
      Date.now(),
    ),
  );
  w.at(32 * MINUTE);
  await w.sweep();
  expect(await w.mine(w.ids.guest)).toBe("drive");
  w.at(35 * MINUTE + 1);
  await w.sweep();
  expect(await w.mine(w.ids.guest)).toBe("view");
});

test("leaving a terminal watch starts the idle time", async () => {
  const w = await world();
  await w.grant(w.ids.teammate, "type");
  const viewer = await w.t.run(async ({ db }) => {
    const rows = fixtureRows(db, "participant-lapse-leave");
    const share = await db.insert("terminal_watch_shares", {
      conversation_id: w.ids.conversation,
      team_id: (await db.get(w.ids.conversation))!.team_id!,
      owner_id: w.ids.owner,
      device: await rows.device(w.ids.owner),
      session: await rows.session(w.ids.owner),
      session_id: "lapse-leave",
      target: "lapse-pane",
    });
    return db.insert("terminal_watch_viewers", {
      share,
      user_id: w.ids.teammate,
      expires_at: START + 20 * MINUTE + 50_000,
      revoked: false,
    });
  });
  w.at(16 * MINUTE);
  await w.sweep();
  w.at(20 * MINUTE);
  await w.t.run(async ({ db }) =>
    deleteTerminalViewer(db, (await db.get(viewer))!),
  );
  w.at(32 * MINUTE);
  await w.sweep();
  expect(await w.mine(w.ids.teammate)).toBe("type");
  w.at(35 * MINUTE + 1);
  await w.sweep();
  expect(await w.mine(w.ids.teammate)).toBe("drive");
});

test("another person taking the baton of a person's turn starts their idle time", async () => {
  const w = await world();
  await w.grant(w.ids.guest, "drive");
  const { binding } = await w.run();
  const projection = await w.turn(binding, w.ids.guest);
  w.at(16 * MINUTE);
  await w.sweep();
  w.at(20 * MINUTE);
  await w.t.run(async (ctx) => {
    const head = await ctx.db
      .query("conversation_execution_heads")
      .withIndex("by_conversation", (q) =>
        q.eq("conversation_id", w.ids.conversation),
      )
      .unique();
    const row = (await ctx.db.get(projection))!;
    await convertTurnBaton(ctx, head!, row, row.open_turn!, {
      run: 1,
      holder: w.ids.owner,
      token: 1,
      now: Date.now(),
    });
  });
  w.at(32 * MINUTE);
  await w.sweep();
  expect(await w.mine(w.ids.guest)).toBe("drive");
  w.at(35 * MINUTE + 1);
  await w.sweep();
  expect(await w.mine(w.ids.guest)).toBe("view");
});
