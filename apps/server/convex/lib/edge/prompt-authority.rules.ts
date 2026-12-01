import { isConversationExecutionStopped } from "../sessionStarts";
import type { Doc } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { isConversationSafetyBlocked } from "../../conversationSafety";

export async function currentPromptBinding(
  ctx: Pick<QueryCtx, "db">,
  conversation: Doc<"conversations">,
  expectedRun?: number,
) {
  const { _id: conversation_id, user_id: owner } = conversation;
  if (
    conversation.execution_protocol_state !== "fenced" ||
    !conversation.owner_device_id ||
    isConversationExecutionStopped(conversation) ||
    isConversationSafetyBlocked(conversation)
  )
    return null;
  const head = await ctx.db
    .query("conversation_execution_heads")
    .withIndex("by_conversation", (q) =>
      q.eq("conversation_id", conversation_id),
    )
    .unique();
  if (
    head?.owner_user_id !== owner ||
    head.protocol_state !== "fenced" ||
    head.current_epoch === undefined ||
    (expectedRun !== undefined && head.current_epoch !== expectedRun) ||
    head.device_move !== undefined
  )
    return null;
  const run = head.current_epoch;
  const binding = await ctx.db
    .query("execution_bindings")
    .withIndex("by_conversation_epoch", (q) =>
      q.eq("conversation_id", conversation_id).eq("epoch", run),
    )
    .unique();
  if (
    !binding ||
    !binding.claim_id ||
    binding.owner_user_id !== owner ||
    binding.owner_device_id !== conversation.owner_device_id
  )
    return null;
  return { head, binding, claimId: binding.claim_id };
}
