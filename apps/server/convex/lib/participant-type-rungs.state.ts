import type { Id } from "../_generated/dataModel";
import type { DatabaseWriter } from "../_generated/server";
import { closeTerminalPane } from "./claims";
import { deleteTerminalShare } from "./terminalWatchRows";

const TYPE_RUNGS_PER_SESSION = 64;

export async function endSessionTyping(
  db: DatabaseWriter,
  conversationId: Id<"conversations">,
) {
  await closeTerminalPane(db, conversationId);
  const share = await db
    .query("terminal_watch_shares")
    .withIndex("by_conversation", (q) =>
      q.eq("conversation_id", conversationId),
    )
    .unique();
  if (share) await deleteTerminalShare(db, share);
  const rows = await db
    .query("session_participants")
    .withIndex("by_conversation_rung", (q) =>
      q.eq("conversation_id", conversationId).eq("rung", "type"),
    )
    .take(TYPE_RUNGS_PER_SESSION);
  for (const row of rows)
    await db.patch(row._id, {
      rung: undefined,
      membership: undefined,
      grantor_membership: undefined,
      device_id: undefined,
      revision: row.revision + 1,
      updated_at: Date.now(),
    });
}
