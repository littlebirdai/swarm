import { jest } from "bun:test";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { asUser, serverTest, type ServerTest } from "./database.testkit";
import { fixtureRows } from "./rows.testkit";

export const EXT = "acme.board";
export const CARDS = {
  name: "cards",
  prefix: "card",
  home: "workspace",
  fields: {
    lane: { type: "enum", options: ["todo", "doing", "done"] },
    owner: { type: "string" },
    points: { type: "number" },
  },
  index: ["lane", "owner", "points"],
};
export const NOTES = {
  name: "notes",
  prefix: "note",
  home: "conversation",
  fields: { text: { type: "string" } },
};
export const SPRINTS = {
  name: "sprints",
  prefix: "spr",
  home: "project",
  fields: { goal: { type: "string" } },
};

export const EXTRA_CAPS = [
  "read:ext.sprints",
  "write:ext.sprints",
  "read:ext.notes",
  "write:ext.notes",
];

export async function seed(
  capabilities = ["read:ext.cards", "write:ext.cards"],
) {
  jest.useFakeTimers();
  const t = serverTest();
  const ids = await t.run(async (ctx) => {
    const rows = fixtureRows(ctx.db, "ext-rows");
    const owner = await rows.user({ name: "Owner" });
    const teammate = await rows.user({ name: "Teammate" });
    const outsider = await rows.user({ name: "Outsider" });
    const leaver = await rows.user({ name: "Leaver" });
    const team = await rows.team({ name: "Team" });
    await rows.membership(owner, team, { role: "admin" });
    await rows.membership(teammate, team);
    const leaverMembership = await rows.membership(leaver, team);
    const project = await ctx.db.insert("projects", {
      user_id: owner,
      team_id: team,
      workspace: `team:${team}`,
      home_scope: `dir:${team}`,
      title: "Main",
      status: "active",
      created_at: 1,
      updated_at: 1,
    });
    return {
      owner,
      teammate,
      outsider,
      leaver,
      team,
      leaverMembership,
      project,
    };
  });
  const ws = `team:${ids.team}`;
  const target = { workspace: ws, extension_id: EXT };
  await asUser(t, ids.owner).mutation(api.extGrants.requestInstall, {
    ...target,
    version_range: "^1",
    capabilities: [...capabilities, ...EXTRA_CAPS],
    collections: [CARDS, SPRINTS, NOTES],
  });
  await asUser(t, ids.owner).mutation(api.extGrants.approveGrant, {
    ...target,
    capabilities: [...capabilities, ...EXTRA_CAPS],
  });
  await settle(t);
  return { t, ws, target, ...ids };
}

export async function settle(t: ServerTest) {
  await t.finishAllScheduledFunctions(() => jest.runAllTimers());
}

export async function actionsFor(t: ServerTest, entityId: string) {
  return t.run(async (ctx) =>
    (await ctx.db.query("sync_actions").collect())
      .filter((a) => a.entity_id === entityId)
      .sort((a, b) => a.position - b.position),
  );
}

export async function range(
  t: ServerTest,
  user: Id<"users">,
  scope_key: string,
) {
  return asUser(t, user).query(api.syncLog.getRange, {
    scope_key,
    from: 0,
    cargo: true,
  });
}

export function actionOf(
  page: Awaited<ReturnType<typeof range>>,
  entityId: string,
) {
  if ("status" in page) return undefined;
  return page.actions.filter((a) => a.entity_id === entityId).at(-1);
}
