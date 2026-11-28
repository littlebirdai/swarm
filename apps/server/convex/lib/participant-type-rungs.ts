import type { Id } from "../_generated/dataModel";
import type { DatabaseWriter } from "../_generated/server";
import { closeTerminalPane } from "./claims";

const TYPE_RUNGS_PER_SESSION = 64;

export async function endSessionTyping(
  db: DatabaseWriter,
  conversationId: Id<"conversations">,
) {
  await closeTerminalPane(db, conversationId);
  const rows = await db
    .query("session_participants")
    .withIndex("by_conversation_user", (q) =>
      q.eq("conversation_id", conversationId),
    )
    .take(TYPE_RUNGS_PER_SESSION);
  for (const row of rows)
    if (row.rung === "type")
      await db.patch(row._id, {
        rung: undefined,
        membership: undefined,
        grantor_membership: undefined,
        device_id: undefined,
        revision: row.revision + 1,
        updated_at: Date.now(),
      });
}
