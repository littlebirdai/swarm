import type { Doc } from "../_generated/dataModel";
import { allocateFencedDeliveryMetadata } from "../executionBindings";
import {
  admitLiveOnDevice,
  isAdmissionRefusal,
} from "./session-admission.state";
import {
  countedTreeRows,
  isCounted,
  isNestingChild,
} from "./session-nesting.rules";
import { writePendingStatus } from "./sessionStatusWriter";

export async function releaseHeldSessionMessages(
  ctx: { db: any },
  conversation: Doc<"conversations">,
) {
  const deferred = await ctx.db
    .query("pending_messages")
    .withIndex("by_conversation_status", (q: any) =>
      q.eq("conversation_id", conversation._id).eq("status", "held"),
    )
    .collect();
  for (const row of deferred) {
    if (row.queued) continue;
    const delivery = row.delivery_protocol_version
      ? null
      : await allocateFencedDeliveryMetadata(
          ctx,
          conversation,
          row.client_id ?? `held:${row._id}`,
        );
    await writePendingStatus(ctx, row._id, {
      status: "pending",
      kill_generation: conversation.pending_kill_generation ?? 0,
      ...(delivery
        ? {
            client_id: row.client_id ?? delivery.deliveryId,
            delivery_protocol_version: delivery.protocolVersion,
            delivery_id: delivery.deliveryId,
            conversation_sequence: delivery.conversationSequence,
            execution_epoch: delivery.executionEpoch,
            delivery_status: "pending",
            owner_user_id: delivery.moveOwnerUserId ?? conversation.user_id,
          }
        : {}),
    });
  }
}

export async function shouldHoldRefusedSessionSend(
  ctx: { db: any },
  conversation: Doc<"conversations">,
  fields: { human?: boolean; origin?: string; from_conversation_id?: string },
) {
  if (conversation.cloud_placement !== "pending") {
    const nested = isNestingChild(conversation);
    const wakingTree =
      !isCounted(conversation) &&
      (nested ||
        conversation.execution_protocol_state === "fenced" ||
        (await countedTreeRows(ctx.db, conversation._id)).length > 0);
    if (nested || wakingTree) {
      try {
        await admitLiveOnDevice(ctx, conversation, {
          kind: wakingTree ? "revive" : "validate",
          checkOnly: !wakingTree,
          patch: wakingTree
            ? {
                status: "active",
                inbox_killed_at: undefined,
                inbox_dismissed_at: undefined,
              }
            : undefined,
        });
      } catch (error) {
        if (
          !isAdmissionRefusal(error) ||
          (fields.human && !fields.origin && !fields.from_conversation_id)
        )
          throw error;
        return true;
      }
    }
  }
  return false;
}
