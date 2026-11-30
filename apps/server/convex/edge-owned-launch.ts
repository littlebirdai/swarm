import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import { verifyDeviceApiToken } from "@platform/auth/convex";
import {
  markDaemonReconciled,
  registeredDaemonBoot,
} from "./lib/execution-boot.state";

const fence = { bearer: v.string(), machine: v.string(), boot: v.string() };

export const confirmBootReconciliation = internalMutation({
  args: fence,
  handler: async (ctx, args) => {
    const auth = await verifyDeviceApiToken(ctx, args.bearer);
    const accepted =
      auth?.deviceId === args.machine &&
      (await markDaemonReconciled(
        ctx,
        auth.userId,
        args.machine,
        args.boot,
        Date.now(),
      ));
    return { v: 1, status: accepted ? "recorded" : "stale" } as const;
  },
});

export const confirmWorktreeRetired = internalMutation({
  args: { ...fence, retirement_id: v.string() },
  handler: async (ctx, args) => {
    const auth = await verifyDeviceApiToken(ctx, args.bearer);
    const stale = { v: 1, status: "stale" } as const;
    if (!auth || auth.deviceId !== args.machine) return stale;
    const registration = await registeredDaemonBoot(
      ctx,
      auth.userId,
      args.machine,
    );
    if (registration?.daemon_boot_id !== args.boot) return stale;
    const id = ctx.db.normalizeId(
      "pending_worktree_retirements",
      args.retirement_id,
    );
    if (!id) return stale;
    const row = await ctx.db.get(id);
    if (
      row &&
      (row.owner_user_id !== auth.userId ||
        row.owner_device_id !== args.machine)
    )
      return stale;
    if (row) await ctx.db.delete(id);
    return { v: 1, status: "recorded" } as const;
  },
});
