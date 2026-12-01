import type { Id } from "../_generated/dataModel";
import {
  assertMoveSettlement,
  requireNoDeviceMove,
} from "./edge/device-move.state";
import { assertActiveRunLease } from "./edge/runLease";
import {
  type DbCtx,
  executionBinding,
  executionHead,
  requireOwnedConversation,
} from "./execution-binding.state";
import { fail } from "./execution-binding.validators";
import {
  attemptMatchesFence,
  type PermitFence,
  type ReadyBindingFence,
} from "./delivery-slot.state";

export async function assertReadyFence(
  ctx: DbCtx,
  head: any,
  binding: any,
  fence: ReadyBindingFence & { now: number },
): Promise<void> {
  if (
    head.protocol_state !== "fenced" ||
    head.current_epoch !== fence.executionEpoch
  ) {
    fail("EXECUTION_EPOCH_FENCE_MISMATCH", "delivery epoch is not current");
  }
  if (
    !binding ||
    binding.state !== "ready" ||
    binding.epoch !== fence.executionEpoch ||
    binding.configuration_revision !== fence.configurationRevision ||
    binding.applied_configuration_revision !== fence.configurationRevision ||
    binding.owner_device_id !== fence.ownerDeviceId ||
    binding.daemon_boot_id !== fence.daemonBootId ||
    binding.runtime_id !== fence.runtimeId ||
    binding.requested_agent !== binding.actual_agent
  ) {
    fail(
      "DELIVERY_BINDING_FENCE_MISMATCH",
      "ready binding does not match epoch, configuration, owner device, daemon boot, runtime, or agent",
    );
  }
  await assertActiveRunLease(ctx, binding, fence.fencingToken, fence.now);
}

export async function verifyAttemptFence(
  ctx: DbCtx,
  userId: Id<"users">,
  fence: PermitFence & { now: number },
  expectedAttemptStates: readonly string[],
  mode?: "settle" | "resolve",
): Promise<{
  conversation: any;
  head: any;
  binding: any;
  message: any;
  attempt: any;
}> {
  const conversation = await requireOwnedConversation(
    ctx,
    fence.conversationId,
    userId,
  );
  const [head, binding, message, attempt] = await Promise.all([
    executionHead(ctx, fence.conversationId),
    executionBinding(ctx, fence.conversationId, fence.executionEpoch),
    ctx.db.get(fence.messageId),
    ctx.db.get(fence.attemptId),
  ]);
  if (!head || !message || !attempt) {
    fail("DELIVERY_PERMIT_NOT_FOUND", "head, message, or attempt is missing");
  }
  if (mode === "settle") await assertMoveSettlement(ctx, head, attempt, fence);
  else requireNoDeviceMove(head);
  const priorAmbiguity =
    mode === "resolve" &&
    fence.fencingToken === undefined &&
    attempt.state === "ambiguous" &&
    head.current_epoch > fence.executionEpoch &&
    binding?.epoch === fence.executionEpoch;
  if (!priorAmbiguity) await assertReadyFence(ctx, head, binding, fence);
  const exact =
    attemptMatchesFence(attempt, fence, userId) &&
    String(head.active_delivery_attempt_id) === String(fence.attemptId) &&
    String(message.active_delivery_attempt_id) === String(fence.attemptId) &&
    message.delivery_id === fence.deliveryId &&
    message.client_id === fence.deliveryId &&
    message.conversation_sequence === fence.conversationSequence &&
    message.execution_epoch === fence.executionEpoch;
  if (!exact)
    fail(
      "DELIVERY_PERMIT_FENCE_MISMATCH",
      "permit no longer owns the exact durable slot",
    );
  if (!expectedAttemptStates.includes(attempt.state)) {
    fail("DELIVERY_ATTEMPT_STATE_MISMATCH", `attempt is ${attempt.state}`);
  }
  return { conversation, head, binding, message, attempt };
}
