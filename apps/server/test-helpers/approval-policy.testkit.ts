import type { FunctionReturnType } from "convex/server";
import type { api } from "../convex/_generated/api";
import { presentToken } from "@platform/auth/tokenFormat";
import type { PermissionRuleRequest } from "@codecast/policy/permissionRules";
import { hashToken } from "../convex/apiTokens";
import type { Id } from "../convex/_generated/dataModel";
import { startUnfencedApprovalRun } from "../convex/lib/approval-run.state";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { insertDevice } from "./device.testkit";

const modules = {
  "./_generated/server.ts": () => import("../convex/_generated/server"),
  "./approvalDecisions.ts": () => import("../convex/approvalDecisions"),
  "./approvalPolicy.ts": () => import("../convex/approvalPolicy"),
  "./permissionRules.ts": () => import("../convex/permissionRules"),
  "./permissions.ts": () => import("../convex/permissions"),
  "./sessionRestart.ts": () => import("../convex/sessionRestart"),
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
    await insertDevice(ctx.db, {
      user_id: owner,
      device_id: "mac-owner",
      label: "Owner Mac",
      platform: "darwin",
      last_seen: Date.now(),
    });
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
  const decide = await seedPolicyDecisions(t, ids.owner, [
    ids.teamConv,
    ids.personalConv,
  ]);
  const { api } = await import("../convex/_generated/api");
  return {
    t,
    decide,
    ids,
    api,
    asAdmin: t.withIdentity({ subject: `${ids.admin}|x` } as any),
    asOwner: t.withIdentity({ subject: `${ids.owner}|x` } as any),
    asHolder: t.withIdentity({ subject: `${ids.holder}|x` } as any),
  };
}

export async function seedPolicyDecisions(
  t: ReturnType<typeof convexTest<typeof schema.tables>>,
  owner: Id<"users">,
  conversations: readonly Id<"conversations">[],
  deviceId = "mac-owner",
) {
  const secret = "approval-policy-fixture";
  const token_hash = await hashToken(secret);
  const runs = await t.run(async (ctx) => {
    await ctx.db.insert("api_tokens", {
      user_id: owner,
      name: "approval policy fixture",
      token_hash,
      device_id: deviceId,
      created_at: Date.now(),
      last_used_at: Date.now(),
    });
    const runIds = new Map<Id<"conversations">, string>();
    for (const conversation_id of conversations) {
      const conversation = await ctx.db.get(conversation_id);
      await ctx.db.patch(conversation_id, { owner_device_id: deviceId });
      runIds.set(
        conversation_id,
        await startUnfencedApprovalRun(ctx, {
          conversation_id,
          owner_user_id: owner,
          owner_device_id: deviceId,
          team_id: conversation?.team_id ?? null,
          agent: "claude",
          channel: "structured",
          launch: {},
        }),
      );
    }
    return [...runIds];
  });
  const runIds = new Map(runs);
  const { api } = await import("../convex/_generated/api");
  return (
    conversation_id: Id<"conversations">,
    request: PermissionRuleRequest,
  ) =>
    t.mutation(api.approvalDecisions.decide, {
      api_token: presentToken(secret, deviceId),
      conversation_id,
      run_id: runIds.get(conversation_id)!,
      request_key: crypto.randomUUID(),
      stage: "provider_asked",
      kind: "permission",
      aspects: [{ ...request, class: request.opaque ? "opaque" : "plain" }],
      tool_name: "Bash",
      arguments_preview: "",
    });
}

export function approvalCardId(
  result: FunctionReturnType<typeof api.approvalDecisions.decide>,
): Id<"pending_permissions"> {
  if (result.outcome !== "ask" || result.card_id === undefined) {
    throw new Error(`Expected an approval card: ${JSON.stringify(result)}`);
  }
  return result.card_id;
}
