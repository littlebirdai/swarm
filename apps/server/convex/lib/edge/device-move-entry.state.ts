import { ConvexError } from "convex/values";
import { internal } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { findConversationByAnyRefWhere } from "../../conversationSessionLookup";
import { resolveSessionLaunchDevice } from "../../sessionLaunch";
import { isConversationSafetyBlocked } from "../../conversationSafety";
import { recordDeviceMove } from "./device-move.state";
import { MOVE_PROOF_WAIT_MS } from "./device-move-proof.rules";

export async function recordNormalMove(
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  args: {
    conversation_id: Id<"conversations">;
    expected_source_epoch: number;
    destination_device_id: string;
    destination_runner_id: Id<"users">;
  },
  now: number,
): Promise<string> {
  const { moveId } = await recordDeviceMove(ctx, args, now);
  await ctx.scheduler.runAfter(
    MOVE_PROOF_WAIT_MS,
    internal.edgeRunLease.expireMoveProof,
    { conversation_id: args.conversation_id, move_id: moveId },
  );
  return moveId;
}

export async function recordOwnerDeviceMove(
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  userId: Id<"users">,
  conversationId: Id<"conversations">,
  destinationDeviceId: string,
  now: number,
): Promise<string> {
  const conversation = await ctx.db.get(conversationId);
  const head = await ctx.db
    .query("conversation_execution_heads")
    .withIndex("by_conversation", (q) =>
      q.eq("conversation_id", conversationId),
    )
    .unique();
  if (
    conversation?.execution_protocol_state !== "fenced" ||
    conversation.user_id !== userId ||
    head?.owner_user_id !== userId ||
    head.current_epoch === undefined
  )
    throw new ConvexError("Only the session owner can move this session");
  if (isConversationSafetyBlocked(conversation))
    throw new ConvexError("This session is held for a safety review");
  if (
    !destinationDeviceId ||
    destinationDeviceId !== destinationDeviceId.trim()
  )
    throw new ConvexError("The destination device ID must be canonical");
  if (conversation.owner_device_id === destinationDeviceId)
    throw new ConvexError("The session is already on that device");
  const device = await resolveSessionLaunchDevice(
    ctx,
    userId,
    destinationDeviceId,
  );
  if (!device)
    throw new ConvexError(
      "Choose one of your devices or a device shared with your team",
    );
  const existing = head.device_move;
  if (existing) {
    const target = existing.replacement ?? existing;
    if (existing.driver?.step === "failed")
      throw new ConvexError(
        "The last move failed: choose a computer for it instead",
      );
    if (existing.phase === "aborting" && !existing.replacement)
      throw new ConvexError("The last move is still being cancelled");
    if (
      !existing.move_id ||
      existing.forced !== undefined ||
      target.destination_device_id !== destinationDeviceId ||
      target.destination_runner_id !== device.user_id
    )
      throw new ConvexError("The session is already moving");
    return existing.move_id;
  }
  return recordNormalMove(
    ctx,
    {
      conversation_id: conversationId,
      expected_source_epoch: head.current_epoch,
      destination_device_id: destinationDeviceId,
      destination_runner_id: device.user_id,
    },
    now,
  );
}

export async function ownerMove(
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  userId: Id<"users">,
  args: { conversation_id: string; device_id?: string; to_device_id?: string },
) {
  const destinationDeviceId = args.device_id ?? args.to_device_id;
  if (!destinationDeviceId) return null;
  const conversation = await findConversationByAnyRefWhere(
    ctx,
    args.conversation_id,
    (candidate) => candidate.user_id === userId,
  );
  if (conversation?.execution_protocol_state !== "fenced") return null;
  const moveId = await recordOwnerDeviceMove(
    ctx,
    userId,
    conversation._id,
    destinationDeviceId,
    Date.now(),
  );
  const source: string | null = conversation.owner_device_id ?? null;
  return {
    ok: true as const,
    command_id: null,
    move_id: moveId,
    source,
    dest: destinationDeviceId,
  };
}
