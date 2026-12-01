import { isClosedSession } from "@codecast/inbox/closedSession";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { enqueueTargetedResume } from "../devices";
import { fencedMoveRefusal } from "./fenced-device-move.rules";
import { isAdmissionRefusal } from "./session-admission.state";

export async function restoreFailedMoveSession(
  ctx: Pick<MutationCtx, "db">,
  userId: Id<"users">,
  conversationId: Id<"conversations">,
) {
  const conversation = await ctx.db.get(conversationId);
  if (
    !conversation?.owner_device_id ||
    conversation.inbox_killed_at ||
    isClosedSession(conversation) ||
    fencedMoveRefusal(conversation)
  )
    return;
  try {
    await enqueueTargetedResume(
      ctx,
      userId,
      conversation,
      conversation.owner_device_id,
      conversation.project_path,
    );
  } catch (error) {
    if (!isAdmissionRefusal(error)) throw error;
  }
}
