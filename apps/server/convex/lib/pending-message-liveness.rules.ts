import { v, type Infer } from "convex/values";
import type { DatabaseWriter } from "../_generated/server";

export const stuckApplyArgs = {
  ids: v.array(v.id("pending_messages")),
  now: v.number(),
  allowHostedWake: v.boolean(),
};
const stuckApplyPage = v.object(stuckApplyArgs);
export type ApplyStuckArgs = Infer<typeof stuckApplyPage>;

export const stuckRetryUpdate = v.object({
  conversationId: v.id("conversations"),
  messageId: v.id("pending_messages"),
  reason: v.optional(v.literal("apply_failed")),
});

export async function writeStuckRetries(
  db: DatabaseWriter,
  now: number,
  updates: Infer<typeof stuckRetryUpdate>[],
) {
  for (const { conversationId, messageId, reason } of updates) {
    const retry = await db
      .query("pending_message_sweep_retries")
      .withIndex("by_message_id", (q) => q.eq("message_id", messageId))
      .first();
    if (reason === undefined) {
      if (retry) await db.delete(retry._id);
    } else if (retry) {
      await db.patch(retry._id, { attempted_at: now, reason });
    } else {
      await db.insert("pending_message_sweep_retries", {
        message_id: messageId,
        conversation_id: conversationId,
        attempted_at: now,
        reason,
      });
    }
  }
}
