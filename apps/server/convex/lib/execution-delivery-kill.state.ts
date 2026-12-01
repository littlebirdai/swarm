import type { Doc } from "../_generated/dataModel";
import type { DbCtx } from "./execution-binding.state";
import {
  deliveryRejectionCodes,
  requeueDeliveryBeforeEffect,
} from "./delivery-slot.state";
import { finishTerminalDelivery } from "./execution-delivery.attempts";

export async function settleBeforeEffectOrCancel(
  ctx: DbCtx,
  slot: {
    conversation: Pick<Doc<"conversations">, "pending_kill_generation">;
    head: Doc<"conversation_execution_heads">;
    message: Doc<"pending_messages">;
    attempt: Doc<"delivery_attempts">;
  },
  disposition: Pick<
    Doc<"delivery_attempts">,
    "failure_code" | "failure_message" | "resolution_evidence"
  > & { completed_at: number },
): Promise<"cancelled" | "requeued"> {
  const { conversation, head, message, attempt } = slot;
  if (
    (message.kill_generation ?? 0) < (conversation.pending_kill_generation ?? 0)
  ) {
    await finishTerminalDelivery(ctx, head, message, attempt, {
      attemptState: "failed-before-effect",
      messageState: "rejected",
      resolutionEvidence: disposition.resolution_evidence,
      rejection: {
        code: deliveryRejectionCodes.finalFailure,
        reason: "session killed before delivery took effect",
      },
      now: disposition.completed_at,
    });
    return "cancelled";
  }
  await requeueDeliveryBeforeEffect(
    ctx,
    head._id,
    message,
    attempt._id,
    disposition,
  );
  return "requeued";
}
