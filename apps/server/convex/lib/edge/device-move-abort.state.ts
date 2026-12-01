import { ConvexError } from "convex/values";
import type { MutationCtx } from "../../_generated/server";
import { expireMoveSettlement } from "./device-move.state";
import { moveSourceEnded } from "./device-move-proof.rules";
import {
  authenticatedMoveContext,
  destinationBinding,
  type RecordedMoveAddress,
} from "./device-move-transition.state";
import { endExecutionRun } from "./runEvents";

type MoveAddress = RecordedMoveAddress & { bearer: string };

export async function abortDeviceMove(
  ctx: Pick<MutationCtx, "db">,
  args: MoveAddress,
  now: number,
) {
  const state = await authenticatedMoveContext(ctx, args);
  const { head, move, source, auth } = state;
  if (
    auth.userId !== source.owner_user_id ||
    auth.deviceId !== source.owner_device_id
  )
    throw new ConvexError("Only the source device can abort a move");
  if (
    (move.forced !== undefined || moveSourceEnded(move)) &&
    (move.driver?.step === "failed" || move.driver?.owner_retried)
  )
    throw new ConvexError(
      "Only the session owner can choose where the failed move resumes",
    );
  if (move.phase === "aborting") return { done: false };
  if (move.source_stopped_at !== undefined || source.state !== "ready")
    throw new ConvexError("A stopped source cannot resume this binding");
  if (move.phase === "preparing") {
    const binding = await destinationBinding(ctx, state);
    if (
      binding.state !== "requested" &&
      binding.state !== "start-failed-before-effect" &&
      binding.state !== "stopped" &&
      binding.state !== "quarantined"
    )
      throw new ConvexError(
        "The destination runtime must be disposed before abort",
      );
  }
  const lease =
    move.source_lease_id && (await ctx.db.get(move.source_lease_id));
  if (lease && lease.released_at === undefined)
    await ctx.db.patch(lease._id, { released_at: now });
  await ctx.db.patch(source._id, { requires_run_lease: true });
  await endExecutionRun(
    ctx,
    source.conversation_id,
    source.epoch,
    "device_move_aborted",
    now,
    true,
  );
  await expireMoveSettlement(ctx, head._id, source.epoch, now);
  const done = move.phase === undefined;
  await ctx.db.patch(head._id, {
    device_move: done ? undefined : { ...move, phase: "aborting" },
    admission_epoch: done ? source.epoch : head.admission_epoch,
    updated_at: now,
  });
  return { done };
}
