import { v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { isValidPaneTarget } from "@codecast/daemon/terminalStream";
import type { TerminalRung } from "@codecast/relay-contract";
import { resolveReachableRunnerDevice } from "../devices";
import { deviceHasFencedTerminal } from "./claims";
import { sessionRung } from "./participant-access.rules";
import { terminalPaneHub } from "./terminal-pane-hub.rules";

type ReadCtx = Pick<QueryCtx, "db">;
type PaneArgs = {
  device_id: string;
  target: string;
  conversation_id?: Id<"conversations">;
};

export const paneArgs = {
  device_id: v.string(),
  target: v.string(),
  conversation_id: v.optional(v.id("conversations")),
};

type QueueArgs = Pick<PaneArgs, "device_id" | "conversation_id">;

export async function resolveQueueDevice(
  ctx: ReadCtx,
  userId: Id<"users">,
  args: QueueArgs,
): Promise<{ userId: Id<"users">; device: Doc<"devices"> } | null> {
  if (args.conversation_id) {
    const conv = await ctx.db.get(args.conversation_id);
    if (!conv) return null;
    const reach = await resolveReachableRunnerDevice(ctx, userId, conv);
    if (!reach || reach.device.device_id !== args.device_id) return null;
    return { userId: reach.runnerUserId, device: reach.device };
  }
  const device = await ctx.db
    .query("devices")
    .withIndex("by_user_device", (q) =>
      q.eq("user_id", userId).eq("device_id", args.device_id),
    )
    .first();
  return device ? { userId, device } : null;
}

export async function resolveQueueUser(
  ctx: ReadCtx,
  userId: Id<"users">,
  args: QueueArgs,
): Promise<Id<"users"> | null> {
  return (await resolveQueueDevice(ctx, userId, args))?.userId ?? null;
}

export async function terminalPaneAccess(
  ctx: ReadCtx,
  viewer: Id<"users">,
  args: PaneArgs,
): Promise<{
  queueUser: Id<"users">;
  rung: TerminalRung;
  hub: string;
} | null> {
  if (!isValidPaneTarget(args.target)) return null;
  const queue = await resolveQueueDevice(ctx, viewer, args);
  if (!queue) return null;
  const conversation = args.conversation_id
    ? await ctx.db.get(args.conversation_id)
    : null;
  let rung: TerminalRung | null =
    queue.userId === viewer || !conversation
      ? "owner"
      : await sessionRung(ctx, viewer, conversation);
  if (!rung) return null;
  if (
    (rung === "owner" || rung === "type") &&
    (await deviceHasFencedTerminal(ctx, queue.device._id))
  )
    rung = "drive";
  return {
    queueUser: queue.userId,
    rung,
    hub: await terminalPaneHub(queue.userId, args.device_id, args.target),
  };
}
