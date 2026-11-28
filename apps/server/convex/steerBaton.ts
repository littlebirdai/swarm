import { getAuthUserId } from "@convex-dev/auth/server";
import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { hasGrantedSendAccess } from "./collab";
import { mutation } from "./functions";
import { release as releaseClaim, renew as renewClaim } from "./lib/claims";
import { checkConversationAccess } from "./privacy";

const leaseArgs = {
  conversation_id: v.id("conversations"),
  token: v.number(),
};

type LeaseArgs = { conversation_id: Id<"conversations">; token: number };

const stale = { status: "stale" as const };

async function mayDrive(
  ctx: MutationCtx,
  user: Id<"users">,
  conversationId: Id<"conversations">,
): Promise<boolean> {
  const conversation = await ctx.db.get(conversationId);
  if (!conversation) return false;
  const access = await checkConversationAccess(ctx, user, conversation);
  if (access === "owner" || access === "team") return true;
  if (access !== "shared") return false;
  return hasGrantedSendAccess(ctx, conversationId, user);
}

function use(args: LeaseArgs, holder: Id<"users">) {
  return {
    resource: { kind: "steer" as const, id: args.conversation_id },
    holder,
    token: args.token,
  };
}

export const renew = mutation({
  args: leaseArgs,
  handler: async (ctx, args) => {
    const user = await getAuthUserId(ctx);
    if (!user || !(await mayDrive(ctx, user, args.conversation_id)))
      return stale;
    const result = await renewClaim(ctx, use(args, user));
    return result.status === "held"
      ? { status: "held" as const, remainingMs: result.remainingMs }
      : stale;
  },
});

export const release = mutation({
  args: leaseArgs,
  handler: async (ctx, args) => {
    const user = await getAuthUserId(ctx);
    if (!user) return stale;
    const result = await releaseClaim(ctx, use(args, user));
    return result.status === "cleared"
      ? { status: "released" as const }
      : stale;
  },
});
