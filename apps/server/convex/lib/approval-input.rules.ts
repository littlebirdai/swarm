import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";

export async function hasPendingApproval(
  ctx: Pick<QueryCtx, "db">,
  conversationId: Id<"conversations">,
) {
  const row = await ctx.db
    .query("pending_permissions")
    .withIndex("by_conversation_status", (q) =>
      q.eq("conversation_id", conversationId).eq("status", "pending"),
    )
    .first();
  return row !== null;
}
