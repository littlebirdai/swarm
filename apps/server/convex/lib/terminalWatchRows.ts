import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import { addCount, type PurgeCounts, type PurgeNode } from "./purgeTree";

const underShare = (share: Doc<"terminal_watch_shares">) => share._id;

export const terminalWatchRows: PurgeNode = {
  table: "terminal_watch_shares",
  index: "by_conversation",
  field: "conversation_id",
  value: (conversation) => conversation._id,
  children: [
    {
      table: "terminal_watch_viewers",
      index: "by_share_user",
      field: "share",
      value: underShare,
    },
    {
      table: "terminal_watch_screens",
      index: "by_share",
      field: "share",
      value: underShare,
      page: 1,
      weight: 10,
    },
  ],
};

export async function purgeTerminalWatch(
  db: DatabaseWriter,
  conversationId: Id<"conversations">,
  counts: PurgeCounts,
) {
  const share = await db
    .query("terminal_watch_shares")
    .withIndex("by_conversation", (q) =>
      q.eq("conversation_id", conversationId),
    )
    .unique();
  if (share) await deleteTerminalShare(db, share, counts);
}

export function terminalWatchScreen(
  db: DatabaseReader,
  share: Id<"terminal_watch_shares">,
) {
  return db
    .query("terminal_watch_screens")
    .withIndex("by_share", (q) => q.eq("share", share))
    .unique();
}

export function terminalWatchViewers(
  db: DatabaseReader,
  share: Id<"terminal_watch_shares">,
) {
  return db
    .query("terminal_watch_viewers")
    .withIndex("by_share_user", (q) => q.eq("share", share));
}

export async function deleteTerminalShare(
  db: DatabaseWriter,
  share: Doc<"terminal_watch_shares">,
  counts?: PurgeCounts,
) {
  const deleteCounted = async (table: string, id: Id<any>) => {
    await db.delete(id);
    if (counts) addCount(counts, table);
  };
  for (const viewer of await terminalWatchViewers(db, share._id).collect())
    await deleteCounted("terminal_watch_viewers", viewer._id);
  const screens = await db
    .query("terminal_watch_screens")
    .withIndex("by_share", (q) => q.eq("share", share._id))
    .collect();
  for (const screen of screens)
    await deleteCounted("terminal_watch_screens", screen._id);
  await deleteCounted("terminal_watch_shares", share._id);
}

export async function deleteTerminalWatchScreen(
  db: DatabaseWriter,
  screen: Doc<"terminal_watch_screens">,
  share?: Doc<"terminal_watch_shares">,
) {
  const current = share ?? (await db.get(screen.share));
  if (
    current &&
    (current.last_stream_requested_at === undefined ||
      current.last_stream_requested_at < screen.requested_at)
  )
    await db.patch(current._id, {
      last_stream_requested_at: screen.requested_at,
    });
  await db.delete(screen._id);
}

export async function deleteTerminalViewer(
  db: DatabaseWriter,
  viewer: Doc<"terminal_watch_viewers">,
) {
  await db.delete(viewer._id);
  const now = Date.now();
  const viewers = await terminalWatchViewers(db, viewer.share).collect();
  if (viewers.some((row) => !row.revoked && row.expires_at > now)) return;
  const screen = await terminalWatchScreen(db, viewer.share);
  if (screen) await deleteTerminalWatchScreen(db, screen);
}
