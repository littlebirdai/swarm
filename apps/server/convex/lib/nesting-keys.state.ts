import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseWriter } from "../_generated/server";
import {
  countedTreeRows,
  isCounted,
  isNestingChild,
  sessionTreeLineage,
} from "./session-nesting.rules";

export const NESTING_KEY_FIELDS = [
  "parent_conversation_id",
  "parent_message_uuid",
  "status",
  "inbox_killed_at",
  "inbox_closed_at",
  "inbox_dismissed_at",
  "cloud_placement",
  "owner_device_id",
  "user_id",
] as const;

export async function stampConversationNestingKeys(
  db: DatabaseWriter,
  row: Doc<"conversations">,
) {
  const counted = isCounted(row);
  const root =
    counted && isNestingChild(row)
      ? (await sessionTreeLineage(db, row)).root._id
      : undefined;
  const nestingLiveRootId = root === row._id ? undefined : root;
  const liveDeviceId = counted ? row.owner_device_id : undefined;
  if (
    row.nesting_live_root_id !== nestingLiveRootId ||
    row.live_device_id !== liveDeviceId
  ) {
    await db.patch(row._id, {
      nesting_live_root_id: nestingLiveRootId,
      live_device_id: liveDeviceId,
    });
  }
}

export async function rekeyNestingDescendants(
  db: DatabaseWriter,
  movedId: Id<"conversations">,
  oldRoot: Id<"conversations">,
) {
  const tree = await countedTreeRows(db, oldRoot);
  const ownTree = oldRoot === movedId ? [] : await countedTreeRows(db, movedId);
  for (const row of [...tree, ...ownTree]) {
    if (row._id === movedId) continue;
    const parentId = row.parent_conversation_id;
    if (
      parentId === movedId ||
      (parentId && (await db.get(parentId))?.parent_conversation_id === movedId)
    ) {
      await stampConversationNestingKeys(db, row);
    }
  }
}

export function openTurnPersonStarter(
  row: Pick<Doc<"run_turn_projections">, "open_turn">,
) {
  const turn = row.open_turn;
  return turn?.starter?.kind === "person" && !turn.baton_converted
    ? turn.starter.id
    : undefined;
}
