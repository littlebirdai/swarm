import { verifyDeviceApiToken } from "@platform/auth/convex";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { heldCommandLease } from "./daemon-claims.state";

type BoundCommand = Pick<
  Doc<"daemon_commands">,
  "_id" | "command" | "executed_at" | "target_device_id"
>;

export async function commandDeviceMatches(
  ctx: Parameters<typeof verifyDeviceApiToken>[0],
  apiToken: string,
  row: BoundCommand,
): Promise<boolean> {
  if (row.command !== "move_files") return true;
  const bound = await verifyDeviceApiToken(ctx, apiToken);
  return bound !== null && bound.deviceId === row.target_device_id;
}

export async function acceptsCommandResult(
  ctx: Pick<MutationCtx, "db"> & Parameters<typeof verifyDeviceApiToken>[0],
  apiToken: string,
  row: BoundCommand,
  bootId: string | undefined,
): Promise<boolean> {
  if (row.command !== "move_files") return true;
  return (
    (await heldCommandLease(ctx.db, row, bootId)) !== null &&
    (await commandDeviceMatches(ctx, apiToken, row))
  );
}
