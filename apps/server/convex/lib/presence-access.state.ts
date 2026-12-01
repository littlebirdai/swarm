import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import { sessionTreeLineage } from "./session-nesting.rules";

export function viewingAccessStamp(row: Doc<"conversations">) {
  return {
    _id: row._id,
    user_id: row.user_id,
    seat_owner_id: row.seat_owner_id,
    owner_user_id: row.owner_user_id,
    team_id: row.team_id,
    is_private: row.is_private,
    team_visibility: row.team_visibility,
    parent_conversation_id: row.parent_conversation_id,
    parent_message_uuid: row.parent_message_uuid,
    started_at: row.started_at,
  };
}

export async function viewingAccessFields(
  db: DatabaseReader,
  row: Doc<"conversations">,
) {
  const { root, ancestors } = await sessionTreeLineage(db, row);
  return {
    viewing_root_id: root._id,
    viewing_access: [row, ...ancestors].map(viewingAccessStamp),
  };
}

export async function refreshViewingAccess(
  db: DatabaseWriter,
  roots: Id<"conversations">[],
) {
  const seen = new Set<Id<"user_presence">>();
  for (const root of roots) {
    const presence = await db
      .query("user_presence")
      .withIndex("by_viewing_root", (q) => q.eq("viewing_root_id", root))
      .collect();
    for (const row of presence) {
      if (seen.has(row._id)) continue;
      seen.add(row._id);
      const viewing =
        row.viewing_conversation_id &&
        (await db.get(row.viewing_conversation_id));
      await db.patch(
        row._id,
        viewing
          ? await viewingAccessFields(db, viewing)
          : {
              viewing_root_id: undefined,
              viewing_access: undefined,
              viewing_conversation_id: undefined,
              viewing_since: undefined,
            },
      );
    }
  }
}
