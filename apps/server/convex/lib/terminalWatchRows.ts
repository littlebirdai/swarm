import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import { recordWatchEnd } from "./participant-activity.state";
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
  return share ? deleteTerminalShare(db, share, counts) : false;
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

export async function teamDeletionRunning(
  db: DatabaseReader,
  teamId: Id<"teams">,
) {
  if (!(await db.get(teamId))?.deleted_at) return false;
  const deletions = await db
    .query("data_deletions")
    .withIndex("by_target", (q) =>
      q.eq("kind", "team").eq("target_id", String(teamId)),
    )
    .collect();
  return deletions.some((deletion) => deletion.status === "running");
}

export async function terminalShareHeldForDeletion(
  db: DatabaseReader,
  shareId: Id<"terminal_watch_shares">,
) {
  const share = await db.get(shareId);
  return !!share && (await teamDeletionRunning(db, share.team_id));
}

export async function deleteSomeTerminalRows<Row>(
  rows: Row[],
  remove: (row: Row) => Promise<boolean>,
  limit: number,
) {
  let deleted = 0;
  for (const row of rows) {
    if (deleted >= limit) break;
    if (await remove(row)) deleted++;
  }
  return deleted;
}

export async function deleteTerminalShare(
  db: DatabaseWriter,
  share: Doc<"terminal_watch_shares">,
  counts?: PurgeCounts,
) {
  if (await teamDeletionRunning(db, share.team_id)) return false;
  await purgeTerminalShare(db, share, counts);
  return true;
}

export async function purgeTerminalShare(
  db: DatabaseWriter,
  share: Doc<"terminal_watch_shares">,
  counts?: PurgeCounts,
) {
  const deleteCounted = async (table: string, id: Id<any>) => {
    await db.delete(id);
    if (counts) addCount(counts, table);
  };
  const now = Date.now();
  for (const viewer of await terminalWatchViewers(db, share._id).collect()) {
    await recordWatchEnd(db, viewer, now);
    await deleteCounted("terminal_watch_viewers", viewer._id);
  }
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
  if (current && (await teamDeletionRunning(db, current.team_id))) return false;
  if (
    current &&
    (current.last_stream_requested_at === undefined ||
      current.last_stream_requested_at < screen.requested_at)
  )
    await db.patch(current._id, {
      last_stream_requested_at: screen.requested_at,
    });
  await db.delete(screen._id);
  return true;
}

export async function deleteTerminalViewer(
  db: DatabaseWriter,
  viewer: Doc<"terminal_watch_viewers">,
) {
  if (await terminalShareHeldForDeletion(db, viewer.share)) return false;
  const now = Date.now();
  await recordWatchEnd(db, viewer, now);
  await db.delete(viewer._id);
  const viewers = await terminalWatchViewers(db, viewer.share).collect();
  if (viewers.some((row) => !row.revoked && row.expires_at > now)) return true;
  const screen = await terminalWatchScreen(db, viewer.share);
  if (screen) await deleteTerminalWatchScreen(db, screen);
  return true;
}
