import { admitLiveOnDevice } from "./session-admission.state";
import { loadRunLeaseClaim, remainingLease } from "./edge/runLease";
import { isConversationSafetyBlocked } from "../conversationSafety";
import { hasOwnedDisposalProof, mintExecutionEpoch } from "./owned-epoch.state";
import { endExecutionRun } from "./edge/runEvents";
import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { executionBinding, executionHead } from "./execution-binding.state";
import { isConversationExecutionStopped } from "./sessionStarts";

type RestartResult = NonNullable<
  Doc<"conversation_execution_heads">["restart_request_ids"]
>[number]["result"];

export async function requestOwnedResume(
  ctx: Pick<MutationCtx, "db">,
  conversation: Pick<Doc<"conversations">, "_id" | "execution_protocol_state">,
  opts: {
    restart?: boolean;
    repair?: boolean;
    send?: boolean;
    requestId?: string;
    restored?: boolean;
  } = {},
): Promise<RestartResult | null> {
  if (conversation.execution_protocol_state !== "fenced") return null;
  const head = await executionHead(ctx, conversation._id);
  const run = head?.current_epoch;
  if (run === undefined) return null;
  const binding = await executionBinding(ctx, conversation._id, run);
  if (!binding?.required_capabilities.includes(STEER_BATON_CAPABILITY))
    return null;
  const previous =
    opts.requestId &&
    head.restart_request_ids?.find(
      (entry: { request_id: string }) => entry.request_id === opts.requestId,
    );
  if (previous) return previous.result;
  const current = await ctx.db.get(conversation._id);
  if (!current) return null;
  const now = Date.now();
  const wasStopped = isConversationExecutionStopped(current);
  const result: RestartResult = {
    conversation_id: current._id,
    restored: opts.restored ?? false,
    outcome: "resumed",
    epoch: run,
  };
  if (
    !head.device_move &&
    head.pending_epoch === undefined &&
    !isConversationSafetyBlocked(current)
  ) {
    if (binding.state === "ready") {
      if (opts.restart)
        await endExecutionRun(ctx, current._id, run, "restart", now);
      const previousLease =
        wasStopped && binding.claim_id
          ? await loadRunLeaseClaim(ctx, current._id, binding.claim_id)
          : null;
      const reopen =
        opts.restart || remainingLease(binding, previousLease, now) > 0;
      if (!opts.send || wasStopped) {
        await ctx.db.patch(head._id, {
          resume_generation: (head.resume_generation ?? 0) + 1,
          ...(reopen
            ? { restart_generation: (head.restart_generation ?? 0) + 1 }
            : {}),
        });
      }
    } else if (
      binding.state === "stopped" ||
      binding.state === "quarantined" ||
      binding.state === "start-ambiguous" ||
      (binding.state === "start-failed-before-effect" &&
        !binding.failure_retryable)
    ) {
      const proof = await hasOwnedDisposalProof(ctx, binding);
      if (proof || opts.repair) {
        result.epoch = await mintExecutionEpoch(
          ctx,
          current,
          head,
          binding,
          now,
          "recovery",
          !proof,
        );
        result.outcome = "minted";
      } else {
        result.outcome = "needs_proof";
        if (!opts.send && !head.pending_recovery_mint)
          await ctx.db.patch(head._id, { pending_recovery_mint: true });
      }
    }
  }

  const retirements = await ctx.db
    .query("pending_worktree_retirements")
    .withIndex("by_conversation", (q) => q.eq("conversation_id", current._id))
    .collect();
  for (const retirement of retirements) await ctx.db.delete(retirement._id);
  if (wasStopped)
    await admitLiveOnDevice(ctx, current, {
      kind: "patch",
      patch: {
        ...(current.status === "completed" ? { status: "active" } : {}),
        inbox_killed_at: undefined,
        inbox_dismissed_at: undefined,
        inbox_closed_at: undefined,
        execution_stopped: undefined,
      },
    });
  if (opts.requestId) {
    await ctx.db.patch(head._id, {
      restart_request_ids: [
        ...(head.restart_request_ids ?? []),
        {
          request_id: opts.requestId,
          result,
        },
      ].slice(-16),
    });
  }
  return result;
}
