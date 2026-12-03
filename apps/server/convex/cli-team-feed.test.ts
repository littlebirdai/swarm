import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { serverTest } from "../test-helpers/database.testkit";
import { fixtureRows } from "../test-helpers/rows.testkit";

const token = "e".repeat(64);
const now = 1_800_000_000_000;
const hour = 60 * 60 * 1000;

async function fixture() {
  const t = serverTest();
  const ids = await t.run(async ({ db }) => {
    const rows = fixtureRows(db, "cli team feed");
    const team = await rows.team();
    const otherTeam = await rows.team();
    const me = await rows.user({ name: "Runner", email: "runner@x.test" });
    const dana = await rows.user({ name: "Dana", email: "dana@x.test" });
    const lee = await rows.user({ name: "Lee", email: "lee@x.test" });
    const hidden = await rows.user({
      name: "Quiet",
      email: "quiet@x.test",
      activity_visibility: "hidden",
    });
    const stranger = await rows.user({
      name: "Stranger",
      email: "stranger@x.test",
    });
    await rows.token(me, token);
    for (const user of [me, dana, lee, hidden])
      await rows.membership(user, team);
    await rows.membership(stranger, otherTeam);
    const shared = (session_id: string, updated_at: number) => ({
      session_id,
      title: session_id,
      team_id: team,
      is_private: false,
      updated_at,
    });
    const mine = await rows.conversation(me, shared("mine-1", now - hour));
    await rows.conversation(me, shared("mine-2", now - 2 * hour));
    const danaNewest = await rows.conversation(
      dana,
      shared("dana-1", now - hour),
    );
    await rows.conversation(dana, shared("dana-2", now - 2 * hour));
    await rows.conversation(dana, shared("dana-3", now - 3 * hour));
    await rows.conversation(dana, {
      ...shared("dana-private", now - 30 * 60 * 1000),
      is_private: true,
    });
    await rows.conversation(lee, shared("lee-1", now - 4 * hour));
    await rows.conversation(hidden, shared("quiet-1", now - hour));
    await rows.conversation(stranger, {
      ...shared("stranger-1", now - hour),
      team_id: otherTeam,
    });
    return { team, me, dana, lee, hidden, stranger, mine, danaNewest };
  });
  return { t, ...ids };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function teamFeed(
  f: Fixture,
  args: {
    per_member_limit?: number;
    member_names?: string[];
    if_none_match?: string;
  } = {},
) {
  return f.t.query(api.cliFeed.teamFeedForCLI, {
    api_token: token,
    team_id: f.team,
    ...args,
  });
}

function sessionsByMember(result: Awaited<ReturnType<typeof teamFeed>>) {
  if (!result.by_member) throw new Error("expected a full team feed");
  return Object.fromEntries(
    Object.values(result.by_member).map((group) => [
      group.name,
      group.sessions.map((row) => row.session_id),
    ]),
  );
}

describe("team feed for the CLI", () => {
  test("groups each visible member's newest sessions in one call", async () => {
    const f = await fixture();
    const result = await teamFeed(f, { per_member_limit: 2 });
    expect(result.unchanged).toBe(false);
    expect(result.me_user_id).toBe(String(f.me));
    expect(sessionsByMember(result)).toEqual({
      Runner: ["mine-1", "mine-2"],
      Dana: ["dana-1", "dana-2"],
      Lee: ["lee-1"],
    });
    expect(result.by_member?.[f.dana]?.user_id).toBe(String(f.dana));
  });

  test("never lists a teammate's private session, a hidden teammate or another team", async () => {
    const f = await fixture();
    const result = await teamFeed(f, { per_member_limit: 50 });
    const all = Object.values(sessionsByMember(result)).flat();
    expect(all).not.toContain("dana-private");
    expect(all).not.toContain("quiet-1");
    expect(all).not.toContain("stranger-1");
    expect(Object.keys(result.by_member ?? {})).not.toContain(String(f.hidden));
  });

  test("clamps the per member limit", async () => {
    const f = await fixture();
    const low = await teamFeed(f, { per_member_limit: 0 });
    expect(sessionsByMember(low).Dana).toEqual(["dana-1"]);
    const high = await teamFeed(f, { per_member_limit: 500 });
    expect(sessionsByMember(high).Dana).toEqual(["dana-1", "dana-2", "dana-3"]);
  });

  test("member names select members and an unknown name is an error", async () => {
    const f = await fixture();
    const result = await teamFeed(f, { member_names: ["dana", "LEE"] });
    expect(sessionsByMember(result)).toEqual({
      Dana: ["dana-1", "dana-2", "dana-3"],
      Lee: ["lee-1"],
    });
    expect(await teamFeed(f, { member_names: ["quiet"] })).toEqual({
      error: 'No team member found matching "quiet"',
    });
  });

  test("rows have the same fields as the single feed", async () => {
    const f = await fixture();
    const team = await teamFeed(f, { member_names: ["dana"] });
    const single = await f.t.query(api.cliFeed.feedForCLI, {
      api_token: token,
      team_id: f.team,
      member_name: "dana",
      limit: 10,
      end_time: now,
    });
    if (!single.conversations) throw new Error(String(single.error));
    expect(team.by_member?.[f.dana]?.sessions).toEqual(single.conversations);
  });

  test("if_none_match answers unchanged until a session is added or updated", async () => {
    const f = await fixture();
    const first = await teamFeed(f);
    if (!first.etag) throw new Error("expected an etag");
    const hit = await teamFeed(f, { if_none_match: first.etag });
    expect(hit).toEqual({
      unchanged: true,
      etag: first.etag,
      me_user_id: String(f.me),
    });

    await f.t.run(async ({ db }) => {
      await db.patch(f.danaNewest, { message_count: 7, updated_at: now });
    });
    const afterUpdate = await teamFeed(f, { if_none_match: first.etag });
    expect(afterUpdate.unchanged).toBe(false);
    expect(afterUpdate.etag).not.toBe(first.etag);

    await f.t.run(async ({ db }) => {
      await fixtureRows(db, "cli team feed new session").conversation(f.lee, {
        session_id: "lee-new",
        title: "lee-new",
        team_id: f.team,
        is_private: false,
        updated_at: now,
      });
    });
    const afterNew = await teamFeed(f, { if_none_match: afterUpdate.etag });
    expect(afterNew.unchanged).toBe(false);
    expect(sessionsByMember(afterNew).Lee).toEqual(["lee-new", "lee-1"]);
  });

  test("a private session does not change the etag a teammate sees", async () => {
    const f = await fixture();
    const first = await teamFeed(f);
    await f.t.run(async ({ db }) => {
      await fixtureRows(db, "cli team feed private session").conversation(
        f.dana,
        {
          session_id: "dana-private-2",
          team_id: f.team,
          is_private: true,
          updated_at: now,
        },
      );
    });
    const next = await teamFeed(f, { if_none_match: first.etag });
    expect(next.unchanged).toBe(true);
  });
});

describe("feed etag for the CLI", () => {
  function feed(f: Fixture, if_none_match?: string) {
    return f.t.query(api.cliFeed.feedForCLI, {
      api_token: token,
      team_id: f.team,
      limit: 20,
      end_time: now,
      ...(if_none_match === undefined ? {} : { if_none_match }),
    });
  }

  test("if_none_match answers unchanged until a session changes", async () => {
    const f = await fixture();
    const first = await feed(f);
    if (!first.etag) throw new Error("expected an etag");
    expect(await feed(f, first.etag)).toEqual({
      unchanged: true,
      etag: first.etag,
    });

    await f.t.run(async ({ db }) => {
      await db.patch(f.mine as Id<"conversations">, {
        title: "renamed",
        updated_at: now,
      });
    });
    const next = await feed(f, first.etag);
    expect(next.unchanged).toBeUndefined();
    expect(next.etag).not.toBe(first.etag);
    expect(next.conversations?.[0].title).toBe("renamed");
  });
});
