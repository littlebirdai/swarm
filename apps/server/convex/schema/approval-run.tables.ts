import { defineTable } from "convex/server";
import { v } from "convex/values";
import {
  approvalLaunch,
  approvalPolicyVersion,
  approvalRequestClass,
  approvalStage,
} from "../lib/approval-run.validators";

export const approvalRunTables = {
  approval_decisions: defineTable({
    conversation_id: v.id("conversations"),
    owner_user_id: v.id("users"),
    run_id: v.string(),
    request_key: v.string(),
    stage: approvalStage,
    action_key: v.string(),
    class: approvalRequestClass,
    outcome: v.union(
      v.literal("allow"),
      v.literal("deny"),
      v.literal("ask"),
      v.literal("defer"),
    ),
    reason: v.string(),
    policy_version: approvalPolicyVersion,
    decided_at: v.number(),
  })
    .index("by_conversation_decided", ["conversation_id", "decided_at"])
    .index("by_decided", ["decided_at"])
    .index("by_owner", ["owner_user_id"]),
  approval_runs: defineTable({
    run_id: v.string(),
    conversation_id: v.id("conversations"),
    owner_user_id: v.id("users"),
    owner_device_id: v.string(),
    team_id: v.union(v.id("teams"), v.null()),
    agent: v.string(),
    channel: v.union(v.literal("structured"), v.literal("none")),
    launch: approvalLaunch,
    status: v.union(v.literal("live"), v.literal("ended")),
    started_at: v.number(),
    ended_at: v.optional(v.number()),
    ended_reason: v.optional(v.string()),
  })
    .index("by_run", ["run_id", "conversation_id"])
    .index("by_conversation_status", ["conversation_id", "status"])
    .index("by_team_status", ["team_id", "status"])
    .index("by_owner_status", ["owner_user_id", "status"])
    .index("by_device_status", ["owner_user_id", "owner_device_id", "status"])
    .index("by_owner", ["owner_user_id"]),
};
