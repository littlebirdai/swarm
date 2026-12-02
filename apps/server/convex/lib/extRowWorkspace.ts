import type { Id } from "../_generated/dataModel";
import { computeWorkspaceKeyDb } from "./accessKeys";

type Ctx = { db: any };

export async function expectedExtRowWorkspace(
  ctx: Ctx,
  row: { workspace: string; conversation_id?: Id<"conversations"> },
): Promise<string> {
  if (!row.conversation_id) return row.workspace;
  const conversation = await ctx.db.get(row.conversation_id);
  if (!conversation) return row.workspace;
  return computeWorkspaceKeyDb(ctx, {
    user_id: conversation.user_id,
    conversation_id: conversation._id,
  });
}

export async function recomputeExtRowsForConversation(
  ctx: Ctx,
  conversationId: Id<"conversations">,
): Promise<number> {
  const rows = await ctx.db
    .query("ext_rows")
    .withIndex("by_conversation", (q: any) =>
      q.eq("conversation_id", conversationId),
    )
    .collect();
  let updated = 0;
  for (const row of rows) {
    const workspace = await expectedExtRowWorkspace(ctx, row);
    if (workspace === row.workspace) continue;
    await ctx.db.patch(row._id, { workspace, updated_at: Date.now() });
    updated++;
  }
  return updated;
}
