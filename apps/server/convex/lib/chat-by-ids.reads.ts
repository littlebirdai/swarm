import { getAuthUserId } from "@convex-dev/auth/server";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { canAccessChannel } from "../chatAccess";
import { admitsChatMessage } from "./channel-sync.rules";
import { chatExtraFor } from "./chat-rows.reads";

type ChatTable = "chat_messages" | "chat_reactions";

async function collectChatByIds<T extends ChatTable>(
  ctx: QueryCtx,
  userId: Id<"users">,
  ids: Id<T>[],
  admit: (row: Doc<T>) => boolean,
) {
  if (ids.length > 100) throw new Error("At most 100 chat ids per read");
  const access = new Map<string, boolean>();
  const rows: Doc<T>[] = [];
  const missing: Id<T>[] = [];
  for (const id of new Set(ids)) {
    const row = (await ctx.db.get(id)) as Doc<T> | null;
    if (row && admit(row)) {
      let allowed = access.get(row.channel_id);
      if (allowed === undefined) {
        allowed = await canAccessChannel(
          ctx,
          userId,
          await ctx.db.get("chat_channels", row.channel_id),
        );
        access.set(row.channel_id, allowed);
      }
      if (allowed) {
        rows.push(row);
        continue;
      }
    }
    missing.push(id);
  }
  return { rows, missing };
}

export async function messagesByIdsRead(
  ctx: QueryCtx,
  { ids }: { ids: Id<"chat_messages">[] },
) {
  const userId = await getAuthUserId(ctx);
  if (!userId) return { status: "unauthenticated" } as const;
  const { rows: messages, missing } = await collectChatByIds(
    ctx,
    userId,
    ids,
    admitsChatMessage,
  );
  return {
    status: "ok",
    messages,
    ...(await chatExtraFor(ctx, messages)),
    missing,
  } as const;
}

export async function reactionsByIdsRead(
  ctx: QueryCtx,
  { ids }: { ids: Id<"chat_reactions">[] },
) {
  const userId = await getAuthUserId(ctx);
  if (!userId) return { status: "unauthenticated" } as const;
  const { rows: reactions, missing } = await collectChatByIds(
    ctx,
    userId,
    ids,
    () => true,
  );
  return { status: "ok", reactions, missing } as const;
}
