import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { resolveSessionLaunchDevice } from "../sessionLaunch";
import { recordNormalMove } from "./edge/device-move-entry.state";
import { startDeviceMoveDriver } from "./edge/device-move-driver.state";
import {
  expireMoveSettlement,
  recordDeviceMove,
} from "./edge/device-move.state";
import { executionHead } from "./execution-binding.state";

export type SeatMove = {
  label: string;
  device_id: string;
  cross_user: boolean;
};

export async function moveFencedSeat(
  ctx: MutationCtx,
  callerId: Id<"users">,
  seat: Doc<"conversations">,
  deviceId: string,
  opts: { forced: boolean },
): Promise<SeatMove> {
  const device = await resolveSessionLaunchDevice(ctx, callerId, deviceId);
  if (!device)
    throw new Error(
      "Choose one of your devices or a device shared with your team",
    );
  const head = await executionHead(ctx, seat._id);
  if (head?.current_epoch === undefined)
    throw new Error("The seat has no running owned session to move");
  const move = {
    conversation_id: seat._id,
    expected_source_epoch: head.current_epoch as number,
    destination_device_id: deviceId,
    destination_runner_id: device.user_id as Id<"users">,
  };
  const now = Date.now();
  if (opts.forced) {
    const { moveId, headId, sourceEpoch, resumeDriver } =
      await recordDeviceMove(
        ctx,
        { ...move, forced_by: seat.user_id } as typeof move,
        now,
      );
    await expireMoveSettlement(ctx, headId, sourceEpoch, now);
    await startDeviceMoveDriver(
      ctx,
      { conversation_id: seat._id, move_id: moveId },
      resumeDriver,
    );
  } else {
    await recordNormalMove(ctx, move, now);
  }
  return {
    label: device.label ?? deviceId,
    device_id: deviceId,
    cross_user: String(device.user_id) !== String(seat.user_id),
  };
}
