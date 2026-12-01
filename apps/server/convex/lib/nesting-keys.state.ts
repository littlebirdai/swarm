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

export async function nestingKeysFor(
  db: Pick<DatabaseWriter, "get">,
  row: Omit<Doc<"conversations">, "_id" | "_creationTime"> &
    Partial<Pick<Doc<"conversations">, "_id">>,
) {
  const counted = isCounted(row);
  const parent =
    counted && isNestingChild(row) && row.parent_conversation_id
      ? await db.get(row.parent_conversation_id)
      : null;
  const root = parent
    ? (await sessionTreeLineage(db, parent)).root._id
    : undefined;
  return {
    ...(root && root !== row._id ? { nesting_live_root_id: root } : {}),
    ...(counted && row.owner_device_id
      ? { live_device_id: row.owner_device_id }
      : {}),
  };
}

export async function nestingKeyUpdates(
  db: Pick<DatabaseWriter, "get">,
  row: Doc<"conversations">,
) {
  const keys = await nestingKeysFor(db, row);
  return {
    ...(row.nesting_live_root_id !== keys.nesting_live_root_id
      ? { nesting_live_root_id: keys.nesting_live_root_id }
      : {}),
    ...(row.live_device_id !== keys.live_device_id
      ? { live_device_id: keys.live_device_id }
      : {}),
  };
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
      const keys = await nestingKeyUpdates(db, row);
      if (Object.keys(keys).length) await db.patch(row._id, keys);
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
