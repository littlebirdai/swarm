import type { Doc, Id } from "../_generated/dataModel";
import { reactivateTasksCanceledOnKill, type TaskCtx } from "./agentTaskRows";

export async function rearmResurfacedSession(
  ctx: TaskCtx,
  conv: Doc<"conversations">,
  userId: Id<"users">,
) {
  if (!conv.inbox_dismissed_at) return 0;
  const rearmed = await reactivateTasksCanceledOnKill(
    ctx,
    conv.user_id,
    conv._id,
  );
  return conv.user_id === userId
    ? rearmed
    : rearmed + (await reactivateTasksCanceledOnKill(ctx, userId, conv._id));
}
