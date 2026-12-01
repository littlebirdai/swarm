import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../functions";
import { isConversationSafetyBlocked } from "../conversationSafety";
import { loadConversationApprovalLayers } from "./approval-policy.rules";
import { rulesForConversation } from "./permissionRules";

export const policyChanged =
  "The approval policy changed while this waited, and it now refuses this.";
export const expiredMessage =
  "No one answered within 1 hour, so this was declined. Reach the goal another way, or report it as blocked.";

export function approvalSessionStopped(conversation: Doc<"conversations">) {
  return (
    isConversationSafetyBlocked(conversation) ||
    conversation.execution_stopped === true ||
    conversation.inbox_closed_at !== undefined ||
    conversation.inbox_killed_at !== undefined
  );
}

export async function liveApprovalPolicy(
  ctx: MutationCtx,
  conversation: Doc<"conversations">,
) {
  const [layers, saved] = await Promise.all([
    loadConversationApprovalLayers(ctx, conversation),
    rulesForConversation(ctx, conversation),
  ]);
  return { ...layers, saved };
}
