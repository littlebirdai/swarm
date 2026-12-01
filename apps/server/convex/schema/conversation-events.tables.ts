import { defineTable } from "convex/server";
import { v } from "convex/values";

export const conversationEventTables = {
  // What happened to a session and who did it (lifecycleEvents.ts): one row
  // per CHANGE of a lifecycle fact, written by the mutation wrapper. `cause`
  // is the surface a mutation named (web:<action>, cli:<verb>, cron:<name>);
  // without one, `stack` keeps the top frames of the writer. Pruned after 60
  // days (lifecycleEvents.prune).
  conversation_events: defineTable({
    conversation_id: v.string(),
    ts: v.number(),
    kind: v.string(),
    changes: v.record(v.string(), v.array(v.union(v.string(), v.null()))),
    cause: v.optional(v.string()),
    stack: v.optional(v.string()),
  })
    .index("by_conversation_ts", ["conversation_id", "ts"])
    .index("by_ts", ["ts"]),
};
