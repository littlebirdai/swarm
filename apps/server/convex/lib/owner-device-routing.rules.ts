import {
  cloudHostManaged,
  cloudPlacementFor,
} from "@codecast/cloud-hosts/cloudPlacement";
import type { Id } from "../_generated/dataModel";
import { pickOwnerDevice, type RoutableDevice } from "../deviceRouting";

export async function resolveOwnerDevice(
  ctx: { db: any },
  userId: Id<"users">,
  opts: {
    projectPath?: string | null;
    gitRoot?: string | null;
    ownerDeviceId?: string | null;
    targetDeviceId?: string | null;
  },
): Promise<string | null> {
  const devices = await ctx.db
    .query("devices")
    .withIndex("by_user_id", (q: any) => q.eq("user_id", userId))
    .collect();
  return pickOwnerDevice(devices as RoutableDevice[], opts, Date.now());
}

export async function cloudPlacementNeeded(
  ctx: { db: any },
  opts: {
    callerUserId?: Id<"users"> | null;
    runnerUserId: Id<"users">;
    conv: any;
    targetDeviceId?: string | null;
    paths: Array<string | null | undefined>;
  },
): Promise<any | null> {
  if (!opts.callerUserId || opts.callerUserId !== opts.runnerUserId)
    return null;
  if (!opts.targetDeviceId || !opts.conv) return null;
  if (opts.conv.cloud_placement || opts.conv.worktree_path) return null;
  const devices = await ctx.db
    .query("devices")
    .withIndex("by_user_id", (q: any) => q.eq("user_id", opts.runnerUserId))
    .collect();
  const target = devices.find((d: any) => d.device_id === opts.targetDeviceId);
  if (!target || !cloudHostManaged(target)) return null;
  const runner = await ctx.db.get(opts.runnerUserId);
  if (runner?.is_bot) return null;
  const locals = devices.filter((d: any) => !d.is_remote);
  if (locals.length === 0) return null;
  return cloudPlacementFor({ target, locals, paths: opts.paths }) === "park"
    ? target
    : null;
}
