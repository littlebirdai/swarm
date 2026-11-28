import { deliverSessionNotification } from "./lib/sessionNotify";
import { listSessionOwnerIds } from "./sessionOwners";

export async function notifySessionAssigned(
  ctx: any,
  conversationId: any,
  recipientIds: any[],
  actorUserId: any,
  note?: string,
): Promise<number> {
  if (recipientIds.length === 0) return 0;
  const conversation = await ctx.db.get(conversationId);
  if (!conversation) return 0;

  const actor = await ctx.db.get(actorUserId);
  const actorName = actor?.name || actor?.email || "A teammate";
  const label =
    (conversation.title || "").trim() || conversation.short_id || "a session";

  let delivered = 0;
  for (const recipientId of recipientIds) {
    if (recipientId.toString() === actorUserId.toString()) continue;
    const ok = await deliverSessionNotification(
      ctx,
      recipientId,
      conversationId,
      "needs_you",
      "Session assigned to you",
      `${actorName} assigned you "${label}"${note ? ` — “${note}”` : ""}`,
      { supersede: false, addressed: true, actorUserId },
    );
    if (ok) delivered++;
  }
  return delivered;
}

export async function notifySessionExecutionTaken(
  ctx: any,
  conversation: {
    _id: any;
    user_id: any;
    owner_user_id?: any;
    title?: string;
    short_id?: string;
  },
  actorUserId: any,
  destination: string,
  source?: string,
  stopRequested = false,
): Promise<number> {
  if (String(conversation.user_id) === String(actorUserId)) return 0;
  const actor = await ctx.db.get(actorUserId);
  const actorName = actor?.name || actor?.email || "A teammate";
  const label =
    conversation.title?.trim() || conversation.short_id || "this session";
  const owners = await listSessionOwnerIds(ctx, conversation._id);
  const recipients = new Set(
    [conversation.user_id, conversation.owner_user_id, ...owners]
      .filter(Boolean)
      .map(String),
  );
  let delivered = 0;
  for (const recipient of recipients) {
    if (recipient === String(actorUserId)) continue;
    const message = `${actorName} took over execution of "${label}". The session is moving ${source ? `from ${source} ` : ""}to ${destination} under ${actorName}'s account and billing.${stopRequested ? " The previous machine has been told to stop its copy." : ""} Assigned owners are unchanged.`;
    if (
      await deliverSessionNotification(
        ctx,
        recipient,
        conversation._id,
        "needs_you",
        "Session execution taken over",
        message,
        { supersede: false, addressed: true, actorUserId },
      )
    )
      delivered++;
  }
  return delivered;
}
