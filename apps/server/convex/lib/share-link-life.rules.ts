import type { Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { participantLapseSettings } from "./participant-rungs.rules";

type SharedConversation = {
  _id?: Id<"conversations">;
  share_token?: string;
  share_token_at?: number;
  profile_pinned_at?: number;
};

export function shareLinkLive(
  conversation: SharedConversation,
  now = Date.now(),
): boolean {
  return (
    !!conversation.share_token &&
    (!!conversation.profile_pinned_at ||
      (conversation.share_token_at ?? 0) >
        now - participantLapseSettings().shareLinkMs)
  );
}

export async function conversationForShareToken(
  db: DatabaseReader,
  token: string,
) {
  const conversation = await db
    .query("conversations")
    .withIndex("by_share_token", (q) => q.eq("share_token", token))
    .first();
  return conversation && shareLinkLive(conversation) ? conversation : null;
}

export async function liveShareToken(
  _db: DatabaseReader,
  conversation: SharedConversation,
): Promise<string | null> {
  return shareLinkLive(conversation) ? conversation.share_token! : null;
}
