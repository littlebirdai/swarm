import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { executionBinding, executionHead } from "./execution-binding.state";

export async function requestOwnedResume(
  ctx: Pick<MutationCtx, "db">,
  conversation: Pick<
    Doc<"conversations">,
    "_id" | "execution_protocol_state" | "execution_stopped"
  >,
  onlyIfStopped = false,
): Promise<boolean> {
  if (conversation.execution_protocol_state !== "fenced") return false;
  const head = await executionHead(ctx, conversation._id);
  const run = head?.current_epoch;
  if (run === undefined) return false;
  const binding = await executionBinding(ctx, conversation._id, run);
  if (!binding?.required_capabilities.includes(STEER_BATON_CAPABILITY))
    return false;
  const retirements = await ctx.db
    .query("pending_worktree_retirements")
    .withIndex("by_conversation", (q) =>
      q.eq("conversation_id", conversation._id),
    )
    .collect();
  for (const retirement of retirements) await ctx.db.delete(retirement._id);
  if (conversation.execution_stopped)
    await ctx.db.patch(conversation._id, { execution_stopped: undefined });
  if (!head.device_move && !head.pending_epoch && binding.state === "ready") {
    if (onlyIfStopped && !conversation.execution_stopped && !retirements.length)
      return true;
    await ctx.db.patch(head._id, {
      resume_generation: (head.resume_generation ?? 0) + 1,
    });
  }
  return true;
}
