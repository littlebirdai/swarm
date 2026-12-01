import { internal } from "../_generated/api";
import type { Scheduler } from "convex/server";
import { requestOwnedRunStop } from "./execution-binding.state";

export async function deleteConversationBySessionIdCore(
  ctx: { db: any; scheduler?: Scheduler },
  args: { session_id: string; conversation_id?: string },
) {
  const matches = await ctx.db
    .query("conversations")
    .withIndex("by_session_id", (q: any) => q.eq("session_id", args.session_id))
    .collect();
  const conv = args.conversation_id
    ? matches.find((m: any) => m._id === args.conversation_id)
    : matches.length === 1
      ? matches[0]
      : null;
  if (!conv && matches.length > 1) {
    return {
      found: true,
      ambiguous: true,
      candidates: matches.map((m: any) => ({
        id: m._id,
        title: m.title,
        message_count: m.message_count,
        created_at: m._creationTime,
        updated_at: m.updated_at,
      })),
      deleted: 0,
      done: true,
    };
  }
  if (!conv) return { found: false, deleted: 0, done: true };
  const msgs = await ctx.db
    .query("messages")
    .withIndex("by_conversation_id", (q: any) =>
      q.eq("conversation_id", conv._id),
    )
    .take(500);
  for (const m of msgs) await ctx.db.delete(m._id);
  // Drop the conversation only once its messages are drained, so a caller
  // can loop until done without orphaning rows past the per-call batch.
  const done = msgs.length < 500;
  if (done) {
    if (conv.execution_protocol_state)
      await requestOwnedRunStop(ctx, conv._id, true);
    await ctx.db.delete(conv._id);
    if (ctx.scheduler)
      await ctx.scheduler.runAfter(
        0,
        internal.sessionDelete.purgeConversationRows,
        { conversation_id: conv._id },
      );
  }
  return { found: true, deleted: msgs.length, done };
}
