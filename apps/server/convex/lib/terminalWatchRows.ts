import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import { purgeChildren, type PurgeCounts, type PurgeNode } from "./purgeTree";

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

const TERMINAL_PURGE_BUDGET = 1000;

export function purgeTerminalWatch(
  ctx: { db: DatabaseWriter },
  conversationId: Id<"conversations">,
  counts: PurgeCounts,
) {
  return purgeChildren(
    ctx,
    [terminalWatchRows],
    { _id: conversationId },
    { left: TERMINAL_PURGE_BUDGET },
    counts,
  );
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
) {
  for (const viewer of await terminalWatchViewers(db, share._id).collect())
    await db.delete(viewer._id);
  const screens = await db
    .query("terminal_watch_screens")
    .withIndex("by_share", (q) => q.eq("share", share._id))
    .collect();
  for (const screen of screens) await db.delete(screen._id);
  await db.delete(share._id);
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
