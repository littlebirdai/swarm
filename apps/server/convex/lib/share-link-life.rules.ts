import type { Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { participantLapseSettings } from "./participant-rungs.rules";

type SharedConversation = {
  _id?: Id<"conversations">;
  share_token?: string;
  share_token_at?: number;
  profile_pinned_at?: number;
};

async function newestRedemptionAt(
  db: DatabaseReader,
  conversationId: Id<"conversations"> | undefined,
) {
  if (!conversationId) return 0;
  const newest = await db
    .query("share_redemptions")
    .withIndex("by_conversation_used", (q) =>
      q.eq("conversation_id", conversationId),
    )
    .order("desc")
    .first();
  return newest?.used_at ?? 0;
}

export async function shareLinkLive(
  db: DatabaseReader,
  conversation: SharedConversation,
  now = Date.now(),
): Promise<boolean> {
  if (!conversation.share_token) return false;
  if (conversation.profile_pinned_at) return true;
  const since = now - participantLapseSettings().shareLinkMs;
  if ((conversation.share_token_at ?? 0) > since) return true;
  return (await newestRedemptionAt(db, conversation._id)) > since;
}

export async function conversationForShareToken(
  db: DatabaseReader,
  token: string,
) {
  const conversation = await db
    .query("conversations")
    .withIndex("by_share_token", (q) => q.eq("share_token", token))
    .first();
  return conversation && (await shareLinkLive(db, conversation))
    ? conversation
    : null;
}

export async function liveShareToken(
  db: DatabaseReader,
  conversation: SharedConversation,
): Promise<string | null> {
  return (await shareLinkLive(db, conversation))
    ? conversation.share_token!
    : null;
}
