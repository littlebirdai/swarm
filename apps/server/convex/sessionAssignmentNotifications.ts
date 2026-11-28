import { deliverSessionNotification } from "./lib/sessionNotify";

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
