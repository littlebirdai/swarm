import { defineTable } from "convex/server";
import { v } from "convex/values";
import { approvalCardAnswer } from "../lib/approval-run.validators";

export const edgePromptAnswerTables = {
  edge_prompt_answers: defineTable({
    conversation_id: v.id("conversations"),
    owner_user_id: v.id("users"),
    actor_user_id: v.string(),
    device_id: v.string(),
    boot: v.string(),
    run: v.number(),
    lease_id: v.id("run_leases"),
    turn_id: v.string(),
    prompt_id: v.string(),
    request_key: v.string(),
    prompt_digest: v.string(),
    answer: approvalCardAnswer,
    finished_at: v.optional(v.number()),
  })
    .index("by_conversation_prompt", [
      "conversation_id",
      "run",
      "lease_id",
      "turn_id",
      "prompt_id",
      "actor_user_id",
    ])
    .index("by_device_boot_pending", [
      "owner_user_id",
      "device_id",
      "boot",
      "finished_at",
    ])
    .index("by_conversation_request_key", ["conversation_id", "request_key"])
    .index("by_run_turn_pending", [
      "conversation_id",
      "run",
      "turn_id",
      "finished_at",
    ])
    .index("by_finished", ["finished_at"])
    .index("by_owner", ["owner_user_id"])
    .index("by_conversation_actor", ["conversation_id", "actor_user_id"]),
};
