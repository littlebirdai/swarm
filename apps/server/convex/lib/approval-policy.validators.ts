import { v } from "convex/values";

export const approvalLevelValidator = v.union(
  v.literal("agent_decides"),
  v.literal("always_ask"),
  v.literal("always_allow"),
  v.literal("never"),
);

export const policyEnforcementValidator = v.union(
  v.literal("team"),
  v.literal("user"),
);

export const approvalPolicyRuleValidator = v.object({
  permission: v.string(),
  pattern: v.string(),
  action: v.union(v.literal("allow"), v.literal("deny")),
});

export const teamApprovalPolicyValidator = v.object({
  actions: v.record(
    v.string(),
    v.object({
      level: approvalLevelValidator,
      enforcement: policyEnforcementValidator,
    }),
  ),
  allowlist: v.optional(v.array(approvalPolicyRuleValidator)),
  denylist: v.optional(v.array(approvalPolicyRuleValidator)),
});

export const ownerApprovalPolicyValidator = v.object({
  actions: v.record(v.string(), approvalLevelValidator),
  allowlist: v.optional(v.array(approvalPolicyRuleValidator)),
  denylist: v.optional(v.array(approvalPolicyRuleValidator)),
});
