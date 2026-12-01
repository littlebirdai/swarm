import type { PaginationOptions } from "convex/server";
import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";

export async function readOwnedPromptCards(
  ctx: QueryCtx,
  conversationId: Id<"conversations">,
  pagination: PaginationOptions,
) {
  const cards = await ctx.db
    .query("pending_permissions")
    .withIndex("by_conversation_status", (q) =>
      q.eq("conversation_id", conversationId).eq("status", "pending"),
    )
    .paginate({ ...pagination, numItems: Math.min(pagination.numItems, 64) });

  const page = cards.page.flatMap<{
    kind: "permission" | "question";
    id: string;
    turn: string;
    rowId: Id<"pending_permissions">;
    toolCallId?: string;
    messageUuid?: string;
  }>((row) => {
    const id = row.fenced_prompt_id;
    const turn = row.fenced_prompt_turn_id;
    if (id === undefined || !turn) return [];
    if (row.kind === "permission")
      return [{ kind: "permission" as const, id, turn, rowId: row._id }];
    const run = row.run_id.split(":").at(-1);
    return [
      {
        kind: "question" as const,
        id,
        turn,
        rowId: row._id,
        toolCallId: row.tool_call_id,
        messageUuid: `owned-prompt:${run}:${turn}:${id}`,
      },
    ];
  });
  return { ...cards, page };
}
