import { convexTest } from "convex-test";
import schema from "../convex/schema";

const modules = {
  "./_generated/server.ts": () => import("../convex/_generated/server"),
  "./approvalDecisions.ts": () => import("../convex/approvalDecisions"),
  "./approvalPolicy.ts": () => import("../convex/approvalPolicy"),
  "./permissionRules.ts": () => import("../convex/permissionRules"),
  "./permissions.ts": () => import("../convex/permissions"),
  "./syncOutbox.ts": () => import("../convex/syncOutbox"),
};

export async function setupPolicyFixture() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const admin = await ctx.db.insert("users", {
      email: "admin@example.com",
      name: "Admin",
      last_heartbeat: Date.now(),
    } as any);
    const owner = await ctx.db.insert("users", {
      email: "owner@example.com",
      name: "Owner",
      last_heartbeat: Date.now(),
    } as any);
    const holder = await ctx.db.insert("users", {
      email: "holder@example.com",
      name: "Holder",
      last_heartbeat: Date.now(),
    } as any);
    const team = await ctx.db.insert("teams", {
      name: "Core",
      created_at: 1,
      invite_code: "core-invite",
    } as any);
    await ctx.db.insert("team_memberships", {
      team_id: team,
      user_id: admin,
      role: "admin",
      joined_at: 1,
    } as any);
    await ctx.db.insert("team_memberships", {
      team_id: team,
      user_id: owner,
      role: "member",
      joined_at: 1,
    } as any);
    await ctx.db.insert("team_memberships", {
      team_id: team,
      user_id: holder,
      role: "member",
      joined_at: 1,
    } as any);
    await ctx.db.insert("devices", {
      user_id: owner,
      device_id: "mac-owner",
      label: "Owner Mac",
      platform: "darwin",
      last_seen: Date.now(),
    } as any);
    const teamConv = await ctx.db.insert("conversations", {
      user_id: owner,
      owner_device_id: "mac-owner",
      team_id: team,
      is_private: false,
      team_visibility: "full",
      session_id: "s-team",
      title: "Team session",
      created_at: 1,
      updated_at: 1,
      git_remote_url: "git@github.com:acme/app.git",
      git_root: "/src/app",
    } as any);
    const personalConv = await ctx.db.insert("conversations", {
      user_id: owner,
      owner_device_id: "mac-owner",
      is_private: true,
      session_id: "s-personal",
      title: "Personal session",
      created_at: 1,
      updated_at: 1,
      git_remote_url: "git@github.com:acme/app.git",
      git_root: "/src/app",
    } as any);
    return { admin, owner, holder, team, teamConv, personalConv };
  });
  const { api } = await import("../convex/_generated/api");
  return {
    t,
    ids,
    api,
    asAdmin: t.withIdentity({ subject: `${ids.admin}|x` } as any),
    asOwner: t.withIdentity({ subject: `${ids.owner}|x` } as any),
    asHolder: t.withIdentity({ subject: `${ids.holder}|x` } as any),
  };
}
