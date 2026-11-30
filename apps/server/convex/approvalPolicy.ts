import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import {
  normalizeOwnerApprovalPolicy,
  normalizeTeamApprovalPolicy,
  type OwnerApprovalPolicy,
  type TeamApprovalPolicy,
} from "@codecast/policy/approval-policy";
import { internal } from "./_generated/api";
import { mutation, query } from "./functions";
import { requireTeamAdmin } from "./lib/access";
import { resolveConversationApproval } from "./lib/approval-policy.rules";
import {
  ownerApprovalPolicyValidator,
  teamApprovalPolicyValidator,
} from "./lib/approval-policy.validators";
import { getAuthenticatedUserId } from "./permissions";

function hasOwnerPolicyEntries(policy: OwnerApprovalPolicy): boolean {
  return (
    Object.keys(policy.actions).length > 0 ||
    (policy.allowlist?.length ?? 0) > 0 ||
    (policy.denylist?.length ?? 0) > 0
  );
}

function hasTeamPolicyEntries(policy: TeamApprovalPolicy): boolean {
  return (
    Object.keys(policy.actions).length > 0 ||
    (policy.allowlist?.length ?? 0) > 0 ||
    (policy.denylist?.length ?? 0) > 0
  );
}

export const getTeamPolicy = query({
  args: { team_id: v.id("teams") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const membership = await ctx.db
      .query("team_memberships")
      .withIndex("by_user_team", (q) =>
        q.eq("user_id", userId).eq("team_id", args.team_id),
      )
      .first();
    if (!membership) return null;
    const team = await ctx.db.get(args.team_id);
    if (!team || team.deleted_at) return null;
    return {
      team_id: team._id,
      policy: team.approval_policy ?? { actions: {} },
      can_edit: membership.role === "admin",
    };
  },
});

export const setTeamPolicy = mutation({
  args: {
    team_id: v.id("teams"),
    policy: teamApprovalPolicyValidator,
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");
    await requireTeamAdmin(ctx, userId, args.team_id);
    const team = await ctx.db.get(args.team_id);
    if (!team || team.deleted_at) throw new Error("Team not found");
    const policy = normalizeTeamApprovalPolicy(args.policy);
    await ctx.db.patch(args.team_id, {
      approval_policy: hasTeamPolicyEntries(policy) ? policy : undefined,
      approval_policy_version: (team.approval_policy_version ?? 0) + 1,
    });
    await ctx.scheduler.runAfter(0, internal.approvalDecisions.recheckOpen, {
      target: { scope: "team", id: args.team_id },
      phase: "cards",
      cursor: null,
    });
    return { policy };
  },
});

export const getUserPolicy = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const user = await ctx.db.get(userId);
    return { policy: user?.approval_policy ?? { actions: {} } };
  },
});

export const setUserPolicy = mutation({
  args: { policy: ownerApprovalPolicyValidator },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");
    const policy = normalizeOwnerApprovalPolicy(args.policy);
    const user = await ctx.db.get(userId);
    await ctx.db.patch(userId, {
      approval_policy: hasOwnerPolicyEntries(policy) ? policy : undefined,
      approval_policy_version: (user?.approval_policy_version ?? 0) + 1,
    });
    await ctx.scheduler.runAfter(0, internal.approvalDecisions.recheckOpen, {
      target: { scope: "user", id: userId },
      phase: "cards",
      cursor: null,
    });
    return { policy };
  },
});

export const getDevicePolicy = query({
  args: { device_id: v.string() },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const device = await ctx.db
      .query("devices")
      .withIndex("by_user_device", (q) =>
        q.eq("user_id", userId).eq("device_id", args.device_id),
      )
      .first();
    if (!device) return null;
    return {
      device_id: device.device_id,
      policy: device.approval_policy ?? { actions: {} },
    };
  },
});

export const setDevicePolicy = mutation({
  args: {
    device_id: v.string(),
    policy: ownerApprovalPolicyValidator,
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");
    const device = await ctx.db
      .query("devices")
      .withIndex("by_user_device", (q) =>
        q.eq("user_id", userId).eq("device_id", args.device_id),
      )
      .first();
    if (!device) throw new Error("Device not found");
    const policy = normalizeOwnerApprovalPolicy(args.policy);
    await ctx.db.patch(device._id, {
      approval_policy: hasOwnerPolicyEntries(policy) ? policy : undefined,
      approval_policy_version: (device.approval_policy_version ?? 0) + 1,
    });
    await ctx.scheduler.runAfter(0, internal.approvalDecisions.recheckOpen, {
      target: { scope: "device", owner_user_id: userId, id: device.device_id },
      phase: "cards",
      cursor: null,
    });
    return { device_id: device.device_id, policy };
  },
});

export const resolveForConversation = query({
  args: {
    conversation_id: v.id("conversations"),
    action_type: v.string(),
    api_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    const conv = await ctx.db.get(args.conversation_id);
    if (!userId || !conv || String(conv.user_id) !== String(userId)) {
      return { level: "agent_decides" as const, source: "default" as const };
    }
    return resolveConversationApproval(ctx, conv, args.action_type);
  },
});
