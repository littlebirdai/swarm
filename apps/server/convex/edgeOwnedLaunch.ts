import { applyOwnedDisposalProof } from "./lib/owned-epoch.state";
import { executionBinding, executionHead } from "./lib/execution-binding.state";
import { v } from "convex/values";
import { internalMutation } from "./functions";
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

export const confirmQuarantinedStopped = internalMutation({
  args: {
    ...fence,
    session: v.string(),
    run: v.number(),
    runtime_id: v.string(),
  },
  handler: async (ctx, args) => {
    const stale = { v: 1, status: "stale" } as const;
    const auth = await verifyDeviceApiToken(ctx, args.bearer);
    if (!auth || auth.deviceId !== args.machine) return stale;
    const id = ctx.db.normalizeId("conversations", args.session);
    if (!id) return stale;
    const [boot, conversation, head, binding] = await Promise.all([
      registeredDaemonBoot(ctx, auth.userId, args.machine),
      ctx.db.get(id),
      executionHead(ctx, id),
      executionBinding(ctx, id, args.run),
    ]);
    if (
      !conversation ||
      !head ||
      !binding ||
      boot?.daemon_boot_id !== args.boot ||
      boot.reconciled_at === undefined ||
      binding.owner_user_id !== auth.userId ||
      binding.owner_device_id !== args.machine ||
      binding.daemon_boot_id !== args.boot ||
      binding.runtime_id !== args.runtime_id ||
      binding.state !== "quarantined" ||
      (head.current_epoch !== args.run &&
        head.orphan_warning_epoch !== args.run &&
        binding.quarantine_stopped_at === undefined)
    )
      return stale;
    if (binding.quarantine_stopped_at === undefined) {
      const now = Date.now();
      await ctx.db.patch(binding._id, { quarantine_stopped_at: now });
      await applyOwnedDisposalProof(ctx, conversation, head, binding, now);
    }
    return { v: 1, status: "recorded" } as const;
  },
});
