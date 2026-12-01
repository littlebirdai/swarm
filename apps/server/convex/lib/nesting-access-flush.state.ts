import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import { advanceCommentsAccessRevision } from "../commentViewWrites";
import { endSessionTyping } from "./participant-type-rungs.state";
import { recheckLeases } from "./participant-rung.state";
import { refreshViewingAccess } from "./presence-access.state";
import { isNestingChild, sessionTreeLineage } from "./session-nesting.rules";

export const accessChanges = Symbol("nestingAccessChanges");
export type AccessChanges = {
  conversations: Set<Id<"conversations">>;
  roots: Set<Id<"conversations">>;
  moved: Set<Id<"conversations">>;
};

export const NESTING_ACCESS_FIELDS = [
  "parent_conversation_id",
  "parent_message_uuid",
  "team_id",
  "is_private",
  "team_visibility",
  "seat_owner_id",
  "owner_user_id",
  "user_id",
  "share_token",
  "owner_device_id",
] as const;

export async function flushAccessChanges(ctx: MutationCtx) {
  const changes = (
    ctx.db as MutationCtx["db"] & { [accessChanges]?: AccessChanges }
  )[accessChanges];
  if (!changes?.conversations.size && !changes?.roots.size) return;
  const rows = new Map<Id<"conversations">, Doc<"conversations">>();
  const movedDescendants = new Set<Id<"conversations">>();
  for (const id of changes.conversations) {
    const direct = await ctx.db.get(id);
    if (direct) {
      rows.set(id, direct);
      changes.roots.add((await sessionTreeLineage(ctx.db, direct)).root._id);
    }
    const queue = [id];
    for (let level = 0; level < 2 && queue.length; level++) {
      const parents = queue.splice(0);
      for (const parent of parents) {
        const children = await ctx.db
          .query("conversations")
          .withIndex("by_parent_conversation_id", (q) =>
            q.eq("parent_conversation_id", parent),
          )
          .take(200);
        for (const child of children) {
          if (!isNestingChild(child)) continue;
          rows.set(child._id, child);
          if (changes.moved.has(id)) movedDescendants.add(child._id);
          queue.push(child._id);
        }
      }
    }
  }
  const ranked = await Promise.all(
    [...rows.values()].map(async (row) => ({
      row,
      depth: (await sessionTreeLineage(ctx.db, row)).depth,
    })),
  );
  ranked.sort((left, right) => left.depth - right.depth);
  for (const { row } of ranked) {
    if (movedDescendants.has(row._id)) await endSessionTyping(ctx.db, row._id);
    await recheckLeases(ctx, row);
    await advanceCommentsAccessRevision(ctx, row);
  }
  for (const id of changes.conversations) {
    if (ctx.scheduler)
      await ctx.scheduler.runAfter(
        0,
        internal.sessionHierarchy.recomputeTreeWorkspaces,
        { conversation_id: id },
      );
  }
  await refreshViewingAccess(ctx.db, [...changes.roots]);
}
