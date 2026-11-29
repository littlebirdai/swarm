// Delivering a session notification to one person (their prefs, the
// needs-input digest window, superseding the previous state row, the push)
// and to every party of a session. Kept apart from notifications.ts so a
// module that only rings someone (devices, accountSwitch, the assignment
// notices) does not import the needs-input check, which reaches agentTasks
// and the whole function graph behind it (ct-92329).
import { isAssignedAwayFromOwnerSet } from "@codecast/inbox/inboxProjection";
import { enqueuePush } from "../pushRouter";
import { listSessionOwnerIds } from "../sessionOwners";
import { cardRangFor } from "./decisionRing";

export type SessionNotifType = "done" | "needs_you" | "failed";

function sessionNotifOptedOut(
  prefs: Record<string, any> | undefined,
  type: SessionNotifType,
): boolean {
  return prefs?.[type] === false;
}

function isSessionStateRow(n: any): boolean {
  return !n.actor_user_id && !n.entity_type && !n.link;
}

export async function deliverSessionNotification(
  ctx: any,
  recipientId: any,
  conversationId: any,
  type: SessionNotifType,
  title: string,
  message: string,
  opts?: { supersede?: boolean; addressed?: boolean; actorUserId?: any },
): Promise<boolean> {
  const user = await ctx.db.get(recipientId);
  if (!user) return false;
  if (sessionNotifOptedOut(user.notification_preferences as any, type))
    return false;
  const isSessionState = !opts?.actorUserId && opts?.supersede !== false;
  if (
    isSessionState &&
    (type === "done" || type === "needs_you") &&
    (await cardRangFor(ctx, conversationId, user))
  )
    return false;

  if (opts?.supersede !== false) {
    const prior = (
      await ctx.db
        .query("notifications")
        .withIndex("by_recipient_conversation", (q: any) =>
          q
            .eq("recipient_user_id", recipientId)
            .eq("conversation_id", conversationId),
        )
        .collect()
    ).filter(isSessionStateRow);

    for (const n of prior) await ctx.db.delete(n._id);
  }

  const notifId = await ctx.db.insert("notifications", {
    recipient_user_id: recipientId,
    type,
    ...(opts?.actorUserId ? { actor_user_id: opts.actorUserId } : {}),
    conversation_id: conversationId,
    message,
    read: false,
    created_at: Date.now(),
  });

  if (user.push_token && user.notifications_enabled) {
    await enqueuePush(ctx, {
      user,
      notification_id: notifId,
      type,
      addressed: opts?.addressed ?? type === "needs_you",
      title,
      body: message,
      data: {
        conversationId,
        type,
      },
    });
  }
  return true;
}

// The runner (user_id) plus every OWNER. An owner is a human actually waiting on
// this session (a Mr Bot fix session parking with "ready to ship?"), so mirror
// the notification to them — same prefs gates, their own row+push. Reads the
// canonical owner SET: a session can have several owners, and they all need to
// hear about it, not just the one cached in owner_user_id.
export async function deliverSessionNotificationToParties(
  ctx: any,
  conversation: { _id: any; user_id: any; owner_user_id?: any },
  type: SessionNotifType,
  title: string,
  message: string,
): Promise<boolean> {
  // Recipients are the UNION of the canonical owner set and the owner_user_id
  // cache. The cache is a safety net, not a second source of truth: a legacy row
  // written before the session_owners backfill has a cached owner but no join
  // row, and it must not silently stop notifying them in the window between
  // deploy and backfill. Once backfilled the two agree, and the Set de-dupes.
  const recipients = await listSessionOwnerIds(ctx, conversation._id);
  if (conversation.owner_user_id) recipients.push(conversation.owner_user_id);

  // The alert follows the inbox row. A session whose owner set excludes the
  // account that runs it has been handed over (the same rule the inbox scan
  // applies), so the runner is not rung about work that is no longer theirs to
  // answer. An unowned session is the runner's own and always rings them.
  const runnerAssignedAway = isAssignedAwayFromOwnerSet(
    recipients,
    conversation.user_id.toString(),
  );
  let delivered = runnerAssignedAway
    ? false
    : await deliverSessionNotification(
        ctx,
        conversation.user_id,
        conversation._id,
        type,
        title,
        message,
      );

  const seen = new Set<string>(
    runnerAssignedAway ? [] : [conversation.user_id.toString()],
  ); // runner: done above
  for (const ownerId of recipients) {
    const key = ownerId.toString();
    if (seen.has(key)) continue;
    seen.add(key);
    if (
      await deliverSessionNotification(
        ctx,
        ownerId,
        conversation._id,
        type,
        title,
        message,
      )
    ) {
      delivered = true;
    }
  }
  return delivered;
}
