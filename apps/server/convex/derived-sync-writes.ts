import type { Doc, Id } from "./_generated/dataModel";
import type { DatabaseWriter } from "./_generated/server";
import { admitsChatMessage, channelSyncScope } from "./lib/channel-sync";
import {
  appendSyncAction,
  buildCargo,
  type SyncAckCollector,
} from "./sync-log-state";

type ChannelEntity = "chat_messages" | "chat_reactions";
type ChannelRow = Doc<ChannelEntity>;

export function channelFields(row: Doc<"chat_messages">) {
  return {
    home_scope: channelSyncScope(String(row.channel_id)),
    timeline: !row.thread_root_id || row.broadcast === true,
  };
}

export function channelTableFor(
  db: DatabaseWriter,
  id: string,
): ChannelEntity | null {
  if (db.normalizeId("chat_messages", id)) return "chat_messages";
  if (db.normalizeId("chat_reactions", id)) return "chat_reactions";
  return null;
}

export function patchedChannelFields(
  before: Doc<"chat_messages"> | null,
  patch: Partial<Doc<"chat_messages">>,
) {
  const next = channelFields({ ...before, ...patch } as Doc<"chat_messages">);
  return {
    ...patch,
    ...("home_scope" in patch || next.home_scope !== before?.home_scope
      ? { home_scope: next.home_scope }
      : {}),
    ...("timeline" in patch || next.timeline !== before?.timeline
      ? { timeline: next.timeline }
      : {}),
  };
}

function channelParent(row: ChannelRow): Id<"chat_messages"> | undefined {
  return "message_id" in row ? row.message_id : row.thread_root_id;
}

function admitted(row: ChannelRow | null): row is ChannelRow {
  return row !== null && (!("content" in row) || admitsChatMessage(row));
}

export async function transitionChannelRow(
  db: DatabaseWriter,
  collector: SyncAckCollector | null,
  table: ChannelEntity,
  before: ChannelRow | null,
  after: ChannelRow | null,
  patch?: Record<string, unknown>,
) {
  const previousScope = before && channelSyncScope(String(before.channel_id));
  const nextScope = after && channelSyncScope(String(after.channel_id));
  if (admitted(before) && (!admitted(after) || previousScope !== nextScope)) {
    await appendSyncAction(
      db,
      collector,
      previousScope!,
      table,
      String(before._id),
      "delete",
      {
        parent_id: channelParent(before),
      },
    );
  }
  if (!admitted(after)) return;
  const full = !patch || !admitted(before) || previousScope !== nextScope;
  await appendSyncAction(
    db,
    collector,
    nextScope!,
    table,
    String(after._id),
    "upsert",
    {
      parent_id: channelParent(after),
      cargo: buildCargo(table, full ? after : patch, { full }),
      access: async () => ({
        access_owner: String(after.user_id),
        access_key: nextScope!,
      }),
    },
  );
}

export async function transitionTaskComment(
  db: DatabaseWriter,
  patchTask: (
    id: Doc<"tasks">["_id"],
    fields: Partial<Doc<"tasks">>,
  ) => Promise<void>,
  before: Doc<"task_comments"> | null,
  after: Doc<"task_comments"> | null,
) {
  const tasks = new Set([before?.task_id, after?.task_id]);
  tasks.delete(undefined);
  for (const taskId of tasks) {
    if (!taskId) continue;
    const task = await db.get(taskId);
    if (!task) continue;
    const removed = before?.task_id === taskId && after?.task_id !== taskId;
    const added = after?.task_id === taskId && before?.task_id !== taskId;
    const now = Date.now();
    const last = removed
      ? await db
          .query("task_comments")
          .withIndex("by_task_created", (q) => q.eq("task_id", taskId))
          .order("desc")
          .first()
      : null;
    await patchTask(taskId, {
      updated_at: now,
      last_comment_at: removed ? last?.created_at : now,
      comment_count: Math.max(
        0,
        (task.comment_count ?? 0) + Number(added) - Number(removed),
      ),
    });
  }
}
