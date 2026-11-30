import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { executionBinding, executionHead } from "./execution-binding.state";
import { patchConversationLifecycle } from "./sessionStatusWriter";

export async function requestOwnedResume(
  ctx: Pick<MutationCtx, "db">,
  conversation: Pick<Doc<"conversations">, "_id" | "execution_protocol_state">,
  opts?: { restart?: boolean; onlyIfStopped?: boolean },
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
  const current = await ctx.db.get(conversation._id);
  let revived = false;
  if (current) {
    const revive: Partial<Doc<"conversations">> = current.execution_stopped ? { execution_stopped: undefined } : {};
    if (current.status === "completed") revive.status = "active";
    if (current.inbox_killed_at !== undefined)
      revive.inbox_killed_at = undefined;
    if (current.inbox_dismissed_at !== undefined)
      revive.inbox_dismissed_at = undefined;
    if (current.inbox_closed_at !== undefined)
      revive.inbox_closed_at = undefined;
    if (current.execution_stopped !== undefined)
      revive.execution_stopped = undefined;
    if (Object.keys(revive).length > 0) {
      revived = true;
      await patchConversationLifecycle(ctx, conversation._id, revive);
    }
  }
  if (!head.device_move && !head.pending_epoch && binding.state === "ready") {
    if (opts?.onlyIfStopped && !revived && !retirements.length) return true;
    if (opts?.restart) {
      await ctx.db.patch(head._id, {
        resume_generation: (head.resume_generation ?? 0) + 1,
        restart_generation: (head.restart_generation ?? 0) + 1,
      });
    } else {
      let hasLiveLease = false;
      if (!revived && binding.claim_id) {
        const lease = await ctx.db
          .query("run_leases")
          .withIndex("by_conversation_claim", (q) =>
            q
              .eq("conversation_id", conversation._id)
              .eq("claim_id", binding.claim_id!),
          )
          .unique();
        hasLiveLease = Boolean(
          lease &&
          lease.binding_id === binding._id &&
          lease.released_at === undefined &&
          lease.expires_at > Date.now(),
        );
      }
      if (!hasLiveLease) {
        await ctx.db.patch(head._id, {
          resume_generation: (head.resume_generation ?? 0) + 1,
        });
      }
    }
  }
  return true;
}
