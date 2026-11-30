import { v } from "convex/values";

export const approvalLaunch = v.object({
  rule: v.optional(v.literal("l4")),
  multi_agent: v.optional(v.boolean()),
  view_image: v.optional(v.boolean()),
  mcp_enabled: v.optional(v.array(v.string())),
});

export const approvalCardAnswer = v.union(
  v.object({ type: v.literal("allow") }),
  v.object({ type: v.literal("deny"), message: v.optional(v.string()) }),
  v.object({
    type: v.literal("answers"),
    answers: v.record(v.string(), v.array(v.string())),
  }),
  v.object({ type: v.literal("option"), option_id: v.string() }),
  v.object({
    type: v.literal("elicitation"),
    action: v.union(
      v.literal("accept"),
      v.literal("decline"),
      v.literal("cancel"),
    ),
    content: v.optional(v.record(v.string(), v.any())),
  }),
  v.object({ type: v.literal("cancel") }),
);

export const approvalSettleActor = v.union(
  v.object({ kind: v.literal("person"), id: v.id("users") }),
  v.object({
    kind: v.literal("system"),
    reason: v.union(
      v.literal("policy_changed"),
      v.literal("unattended_timeout"),
      v.literal("session_ended"),
      v.literal("abandoned"),
      v.literal("agent_cancelled"),
      v.literal("no_open_turn"),
    ),
  }),
);

export const approvalRequestClass = v.union(
  v.literal("plain"),
  v.literal("protected"),
  v.literal("opaque"),
  v.literal("inert"),
  v.literal("question"),
  v.literal("unclassified"),
);

export const approvalAspect = v.object({
  class: approvalRequestClass,
  permission: v.string(),
  patterns: v.array(v.string()),
  always: v.array(v.string()),
  opaque: v.optional(v.boolean()),
});

export const approvalCardKind = v.union(
  v.literal("permission"),
  v.literal("question_routine"),
  v.literal("question_escalation"),
);

export const approvalStage = v.union(
  v.literal("pre_check"),
  v.literal("provider_asked"),
  v.literal("no_open_turn"),
);

export const approvalPolicyVersion = v.object({
  team: v.number(),
  user: v.number(),
  device: v.number(),
});

export const approvalQuestion = v.object({
  type: v.union(
    v.literal("plan"),
    v.literal("input"),
    v.literal("form"),
    v.literal("url"),
  ),
  summary: v.string(),
  questions: v.optional(
    v.array(
      v.object({
        id: v.string(),
        label: v.string(),
        description: v.optional(v.string()),
        multiple: v.optional(v.boolean()),
        allow_text: v.optional(v.boolean()),
        options: v.optional(
          v.array(
            v.object({
              id: v.string(),
              label: v.string(),
              description: v.optional(v.string()),
            }),
          ),
        ),
      }),
    ),
  ),
  schema: v.optional(v.record(v.string(), v.any())),
  url: v.optional(v.string()),
});
