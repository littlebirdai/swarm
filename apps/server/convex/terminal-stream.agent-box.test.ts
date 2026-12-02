import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { wakePane } from "./terminalStream";
import { terminalPaneAccess } from "./lib/terminal-pane-access.rules";
import { terminalPaneHub } from "./lib/terminal-pane-hub.rules";

const ME = "u".repeat(31) + "m";
const BOT = "u".repeat(31) + "b";
const STRANGER = "u".repeat(31) + "s";
const TEAM = "t".repeat(32);

function fixtures(opts: { owners?: string[]; orphan?: boolean } = {}) {
  const owners = opts.owners ?? [ME];
  return makeFakeDb({
    users: [
      { _id: ME, name: "Me" },
      { _id: STRANGER, name: "Stranger" },
      { _id: BOT, name: "Mr Bot", is_bot: true, team_id: TEAM },
    ],
    team_memberships: [
      { _id: "tm1", user_id: ME, team_id: TEAM, role: "member" },
      { _id: "tm2", user_id: STRANGER, team_id: TEAM, role: "member" },
    ],
    devices: [
      {
        _id: "d1",
        user_id: ME,
        device_id: "mydev",
        label: "macOS - MacBook",
        platform: "darwin",
        last_seen: 0,
      },
      {
        _id: "d2",
        user_id: BOT,
        device_id: "botdev",
        label: "macOS - Mac-mini",
        platform: "darwin",
        last_seen: 0,
      },
    ],
    conversations: [
      {
        _id: "conv1",
        session_id: "sess1",
        user_id: BOT,
        owner_user_id: owners[0],
        owner_device_id: "botdev",
        ...(opts.orphan ? { parent_conversation_id: "gone" } : {}),
      },
    ],
    session_owners: owners.map((u, i) => ({
      _id: `so${i}`,
      conversation_id: "conv1",
      user_id: u,
    })),
    terminal_pane_wakes: [],
    claims: [],
    daemon_commands: [],
  });
}

const as = (db: any, userId: string): any => ({
  db,
  auth: {
    getUserIdentity: async () => ({
      subject: `${userId}|sess`,
      tokenIdentifier: "x",
    }),
  },
});
const run = (fn: any, ctx: any, args: any) =>
  ((fn as any)._handler ?? (fn as any).handler)(ctx, args);
// Seeded tables receive inserts in place; a table that was never seeded only
// shows up in the insert log.
const inserted = (db: any, table: string) =>
  db._tables[table] ??
  db._inserted.filter((i: any) => i.table === table).map((i: any) => i.doc);

describe("agent-box relay", () => {
  test("the session owner wakes the bot's pane in the bot's queue with the pane hub", async () => {
    const db = fixtures();
    const args = {
      device_id: "botdev",
      target: "cc-resume-1234abcd",
      conversation_id: "conv1",
    };
    const hub = await terminalPaneHub(BOT, "botdev", "cc-resume-1234abcd");
    expect(await run(wakePane, as(db, ME), args)).toEqual({
      ok: true,
      dispatched: true,
      hub,
    });
    const cmds = inserted(db, "daemon_commands").filter(
      (c: any) => c.command === "stream_pane",
    );
    expect(cmds).toHaveLength(1);
    expect(cmds[0].user_id).toBe(BOT);
    expect(cmds[0].target_device_id).toBe("botdev");
    expect(JSON.parse(cmds[0].args)).toEqual({
      target: "cc-resume-1234abcd",
      hub,
    });
    expect(inserted(db, "terminal_pane_wakes")[0].user_id).toBe(BOT);
    expect(await run(wakePane, as(db, ME), args)).toEqual({
      ok: true,
      dispatched: false,
      hub,
    });
    expect(inserted(db, "daemon_commands")).toHaveLength(1);
    expect(
      await terminalPaneAccess(as(db, ME), ME as any, args as any),
    ).toMatchObject({ queueUser: BOT, hub });
  });

  test("a teammate who does not own the session gets nothing", async () => {
    const db = fixtures();
    const args = {
      device_id: "botdev",
      target: "cc-resume-1234abcd",
      conversation_id: "conv1",
    };
    expect(await run(wakePane, as(db, STRANGER), args)).toEqual({
      ok: false,
      reason: "unknown-device",
    });
    expect(inserted(db, "daemon_commands")).toHaveLength(0);
    expect(
      await terminalPaneAccess(as(db, STRANGER), STRANGER as any, args as any),
    ).toBeNull();
  });

  test("the conversation must actually run on that device", async () => {
    const db = fixtures();
    expect(
      await run(wakePane, as(db, ME), {
        device_id: "mydev",
        target: "cc-x",
        conversation_id: "conv1",
      }),
    ).toEqual({ ok: false, reason: "unknown-device" });
  });

  test("without a conversation the relay stays own-device only and the owner may type", async () => {
    const db = fixtures();
    expect(
      await run(wakePane, as(db, ME), { device_id: "botdev", target: "cc-x" }),
    ).toEqual({ ok: false, reason: "unknown-device" });
    expect(
      (await run(wakePane, as(db, ME), { device_id: "mydev", target: "cc-x" }))
        .ok,
    ).toBe(true);
    expect(
      await terminalPaneAccess(as(db, ME), ME as any, {
        device_id: "mydev",
        target: "cc-x",
      }),
    ).toMatchObject({ rung: "owner" });
  });

  test("an invalid pane target is refused before any lookup", async () => {
    const db = fixtures();
    expect(
      await terminalPaneAccess(as(db, ME), ME as any, {
        device_id: "mydev",
        target: "bad target;",
      }),
    ).toBeNull();
  });

  test("a session owner with no standing on the session is refused, not given watch access", async () => {
    const db = fixtures({ orphan: true });
    const args = {
      device_id: "botdev",
      target: "cc-resume-1234abcd",
      conversation_id: "conv1",
    };
    expect(
      await terminalPaneAccess(as(db, ME), ME as any, args as any),
    ).toBeNull();
    expect(await run(wakePane, as(db, ME), args)).toEqual({
      ok: false,
      reason: "unknown-device",
    });
    expect(inserted(db, "daemon_commands")).toHaveLength(0);
  });
});
