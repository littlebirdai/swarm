import { describe, expect, test } from "bun:test";
import {
  provisionStandingAgent,
  userCanAccessAnchor,
  userCanAdminAnchor,
  visibleAnchorsForUser,
} from "./anchors";
import { makeFakeDb } from "./testDb";

// These guard the multi-tenant boundary: a regression here re-opens the
// run-as-host / cross-team authorization holes the adversarial review caught.

const ME = "users_me" as any;
const STRANGER = "users_stranger" as any;
const TEAMMATE = "users_teammate" as any;
const TEAM = "teams_acme" as any;

function ctxWith(tables: Record<string, any[]>) {
  return { db: makeFakeDb(tables) } as any;
}

test.each([
  ["host", { host_user_id: ME }],
  ["personal owner", { host_user_id: STRANGER, scope_user_id: ME }],
] as const)(
  "the %s can access and administer the anchor",
  async (_role, anchor) => {
    const ctx = ctxWith({ team_memberships: [] });
    expect(await userCanAccessAnchor(ctx, ME, anchor as any)).toBe(true);
    expect(await userCanAdminAnchor(ctx, ME, anchor as any)).toBe(true);
  },
);

describe("userCanAdminAnchor", () => {
  test("a team ADMIN can admin", async () => {
    const ctx = ctxWith({
      team_memberships: [
        { _id: "m1", user_id: TEAMMATE, team_id: TEAM, role: "admin" },
      ],
    });
    expect(
      await userCanAdminAnchor(ctx, TEAMMATE, {
        host_user_id: ME,
        team_id: TEAM,
      } as any),
    ).toBe(true);
  });
  test("a plain team MEMBER cannot admin (can only use)", async () => {
    const ctx = ctxWith({
      team_memberships: [
        { _id: "m1", user_id: TEAMMATE, team_id: TEAM, role: "member" },
      ],
    });
    const anchor = { host_user_id: ME, team_id: TEAM } as any;
    expect(await userCanAccessAnchor(ctx, TEAMMATE, anchor)).toBe(true); // may use
    expect(await userCanAdminAnchor(ctx, TEAMMATE, anchor)).toBe(false); // may not retire/rename
  });
  test("a stranger cannot admin", async () => {
    const ctx = ctxWith({
      team_memberships: [
        { _id: "m1", user_id: TEAMMATE, team_id: TEAM, role: "admin" },
      ],
    });
    expect(
      await userCanAdminAnchor(ctx, STRANGER, {
        host_user_id: ME,
        team_id: TEAM,
      } as any),
    ).toBe(false);
  });
});

describe("userCanAccessAnchor", () => {
  test("a member of the anchor's team can access", async () => {
    const ctx = ctxWith({
      team_memberships: [{ _id: "m1", user_id: TEAMMATE, team_id: TEAM }],
    });
    const anchor = { host_user_id: ME, team_id: TEAM } as any;
    expect(await userCanAccessAnchor(ctx, TEAMMATE, anchor)).toBe(true);
  });

  test("a stranger (not host, not scope user, not team member) is denied", async () => {
    const ctx = ctxWith({
      team_memberships: [{ _id: "m1", user_id: TEAMMATE, team_id: TEAM }],
    });
    const anchor = { host_user_id: ME, team_id: TEAM } as any;
    expect(await userCanAccessAnchor(ctx, STRANGER, anchor)).toBe(false);
  });

  test("a personal (no-team) anchor denies everyone but its owner/host", async () => {
    const ctx = ctxWith({ team_memberships: [] });
    const anchor = { host_user_id: ME, scope_user_id: ME } as any;
    expect(await userCanAccessAnchor(ctx, STRANGER, anchor)).toBe(false);
  });

  test("a null anchor is denied", async () => {
    const ctx = ctxWith({ team_memberships: [] });
    expect(await userCanAccessAnchor(ctx, ME, null)).toBe(false);
  });
});

describe("visibleAnchorsForUser", () => {
  const ORG_ON = { _id: TEAM, name: "Acme", features: { org: true } };
  test("returns the caller's personal anchor plus their teams', dedup + excluding decommissioned", async () => {
    const ctx = ctxWith({
      anchors: [
        { _id: "a_personal", scope_user_id: ME, status: "active" },
        { _id: "a_team", team_id: TEAM, status: "active" },
        { _id: "a_both", team_id: TEAM, scope_user_id: ME, status: "active" },
        { _id: "a_dead", team_id: TEAM, status: "decommissioned" },
      ],
      teams: [ORG_ON],
      team_memberships: [{ _id: "m1", user_id: ME, team_id: TEAM }],
    });
    const out = await visibleAnchorsForUser(ctx, ME);
    const ids = out.map((a: any) => a._id).sort();
    expect(ids).toEqual(["a_both", "a_personal", "a_team"]);
  });

  // The org feature is per team and default off. A team with it off shows
  // none of its seats, and a person whose teams all have it off sees no
  // personal seat either: the bot must not reach any roster, chat or face
  // row of a workspace that never turned the feature on.
  test("a team with org off shows no seats, its own or the caller's personal one", async () => {
    const ctx = ctxWith({
      anchors: [
        { _id: "a_personal", scope_user_id: ME, status: "active" },
        { _id: "a_team", team_id: TEAM, status: "active" },
      ],
      teams: [{ _id: TEAM, name: "Acme", features: { chat: true } }],
      team_memberships: [{ _id: "m1", user_id: ME, team_id: TEAM }],
    });
    expect(await visibleAnchorsForUser(ctx, ME)).toEqual([]);
  });

  test("one org enabled team lends the personal seat, and only that team's seats show", async () => {
    const OTHER = "teams_other" as any;
    const ctx = ctxWith({
      anchors: [
        { _id: "a_personal", scope_user_id: ME, status: "active" },
        { _id: "a_team", team_id: TEAM, status: "active" },
        { _id: "a_other", team_id: OTHER, status: "active" },
      ],
      teams: [ORG_ON, { _id: OTHER, name: "Other", features: {} }],
      team_memberships: [
        { _id: "m1", user_id: ME, team_id: TEAM },
        { _id: "m2", user_id: ME, team_id: OTHER },
      ],
    });
    const ids = (await visibleAnchorsForUser(ctx, ME))
      .map((a: any) => a._id)
      .sort();
    expect(ids).toEqual(["a_personal", "a_team"]);
  });

  test("excludes anchors of teams the caller does not belong to", async () => {
    const ctx = ctxWith({
      anchors: [
        { _id: "a_team", team_id: TEAM, status: "active" },
        { _id: "a_other", team_id: "teams_other", status: "active" },
      ],
      teams: [ORG_ON, { ...ORG_ON, _id: "teams_other" }],
      team_memberships: [{ _id: "m1", user_id: ME, team_id: TEAM }],
    });
    const out = await visibleAnchorsForUser(ctx, ME);
    expect(out.map((anchor) => anchor._id)).toEqual(["a_team"]);
  });
});

test("a newly provisioned anchor is unattended", async () => {
  const tables = {
    users: [{ _id: ME, name: "Owner" }],
    devices: [
      {
        _id: "devices_standing",
        user_id: ME,
        device_id: "standing-mac",
        last_seen: Date.now(),
      },
    ],
    anchors: [],
    conversations: [] as Array<{ _id: string; unattended?: boolean }>,
    team_memberships: [],
  };
  const result = await provisionStandingAgent(ctxWith(tables), ME, {
    scope_type: "user",
    bootstrap: false,
  });
  expect(
    tables.conversations.find((row) => row._id === result.conversation_id)
      ?.unattended,
  ).toBe(true);
});
