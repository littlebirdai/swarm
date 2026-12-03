import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import {
  applyOwnedDisposalProof,
  hasOwnedDisposalProof,
} from "./owned-epoch.state";
import { executionBinding } from "./execution-binding.state";
import { ConvexError } from "convex/values";
import {
  OWNED_AGENTS,
  type OwnedAgentStatus,
} from "@codecast/agent-clients/executionBinding";
import type { Id } from "../_generated/dataModel";
import type { DbCtx } from "./execution-binding.state";
import {
  fail,
  requireNonEmpty,
  requireSafePositive,
} from "./execution-binding.validators";
import { flagUnownedBootSessions } from "./unowned-boot.state";

export async function registeredDaemonBoot(
  ctx: DbCtx,
  userId: Id<"users">,
  ownerDeviceId: string,
): Promise<any | null> {
  return await (ctx.db as any)
    .query("execution_daemon_boots")
    .withIndex("by_user_device", (q: any) =>
      q.eq("user_id", userId).eq("owner_device_id", ownerDeviceId),
    )
    .first();
}

export function ownedAgentsOf(
  boot: { agent_statuses: readonly OwnedAgentStatus[] } | null | undefined,
) {
  return (
    boot?.agent_statuses
      .filter(({ status }) => status === "owned")
      .map(({ agent }) => agent) ?? []
  );
}

export function bootOwnsAgent(
  boot: Parameters<typeof ownedAgentsOf>[0],
  agent: string,
): boolean {
  return ownedAgentsOf(boot).some((owned) => owned === agent);
}

export async function startExecutionDaemonBootInDb(
  ctx: DbCtx,
  userId: Id<"users">,
  args: { ownerDeviceId: string; daemonBootId: string; now: number },
): Promise<{ boot_number: number }> {
  requireNonEmpty(args.ownerDeviceId, "ownerDeviceId");
  requireNonEmpty(args.daemonBootId, "daemonBootId");
  const prior = await ctx.db
    .query("execution_daemon_boot_allocations")
    .withIndex("by_boot", (query: any) =>
      query
        .eq("user_id", userId)
        .eq("owner_device_id", args.ownerDeviceId)
        .eq("daemon_boot_id", args.daemonBootId),
    )
    .unique();
  if (prior) return { boot_number: prior.boot_number };
  const existing = await registeredDaemonBoot(ctx, userId, args.ownerDeviceId);
  const boot_number = (existing?.boot_number ?? 0) + 1;
  const row = {
    daemon_boot_id: args.daemonBootId,
    boot_number,
    registration_seq: 0,
    reconciled_at: undefined,
    registered_at: args.now,
    agent_statuses: OWNED_AGENTS.map((agent) => ({
      agent,
      status: "probing" as const,
    })),
  };
  if (existing) {
    await ctx.db.patch(existing._id, { ...row, edge_baton_hello: undefined });
  } else {
    await ctx.db.insert(
      "execution_daemon_boots" as never,
      {
        ...row,
        user_id: userId,
        owner_device_id: args.ownerDeviceId,
      } as never,
    );
  }
  await ctx.db.insert("execution_daemon_boot_allocations", {
    user_id: userId,
    owner_device_id: args.ownerDeviceId,
    daemon_boot_id: args.daemonBootId,
    boot_number,
  });
  return { boot_number };
}

export async function registerExecutionDaemonBootInDb(
  ctx: DbCtx,
  userId: Id<"users">,
  args: {
    ownerDeviceId: string;
    daemonBootId: string;
    bootNumber: number;
    registrationSeq: number;
    agentStatuses: readonly OwnedAgentStatus[];
    now: number;
  },
): Promise<{ status: "accepted" | "superseded" }> {
  requireSafePositive(args.bootNumber, "bootNumber");
  requireSafePositive(args.registrationSeq, "registrationSeq");
  const existing = await registeredDaemonBoot(ctx, userId, args.ownerDeviceId);
  if (existing && args.bootNumber < existing.boot_number)
    throw new ConvexError({
      code: "stale_boot",
      message: `stale_boot: boot ${args.bootNumber} is older than boot ${existing.boot_number}`,
    });
  if (
    !existing ||
    args.bootNumber !== existing.boot_number ||
    args.daemonBootId !== existing.daemon_boot_id
  )
    fail(
      "EXECUTION_BINDING_FENCE_MISMATCH",
      "Daemon boot must start before it can register",
    );
  if (args.registrationSeq <= existing.registration_seq)
    return { status: "superseded" };
  if (
    args.agentStatuses.length !== OWNED_AGENTS.length ||
    OWNED_AGENTS.some(
      (agent) =>
        args.agentStatuses.filter((status) => status.agent === agent).length !==
        1,
    )
  ) {
    fail(
      "EXECUTION_CAPABILITY_MISMATCH",
      "Registration must report one status per owned agent",
    );
  }
  await ctx.db.patch(existing._id, {
    registration_seq: args.registrationSeq,
    registered_at: args.now,
    agent_statuses: args.agentStatuses,
  });
  if (
    JSON.stringify(existing.agent_statuses) !==
    JSON.stringify(args.agentStatuses)
  )
    await flagUnownedBootSessions(
      ctx,
      userId,
      args.ownerDeviceId,
      args.daemonBootId,
      args.agentStatuses,
    );
  return { status: "accepted" };
}

export async function markDaemonReconciled(
  ctx: DbCtx,
  userId: Id<"users">,
  device: string,
  bootId: string,
  now: number,
): Promise<boolean> {
  const row = await registeredDaemonBoot(ctx, userId, device);
  if (!row || row.daemon_boot_id !== bootId) return false;
  if (row.reconciled_at !== undefined) return true;
  await ctx.db.patch(row._id, { reconciled_at: now });
  const heads = await ctx.db
    .query("conversation_execution_heads")
    .withIndex("by_owner_state_idle", (q: any) =>
      q.eq("owner_user_id", userId).eq("protocol_state", "fenced"),
    )
    .collect();
  for (const head of heads) {
    const conversation = await ctx.db.get(head.conversation_id);
    if (!conversation) continue;
    for (const epoch of new Set([
      head.current_epoch,
      head.orphan_warning_epoch,
    ])) {
      if (epoch === undefined) continue;
      const binding = await executionBinding(ctx, head.conversation_id, epoch);
      if (
        binding?.owner_device_id === device &&
        binding.required_capabilities.includes(STEER_BATON_CAPABILITY) &&
        (epoch === head.orphan_warning_epoch ||
          conversation.owner_device_id === device) &&
        binding.daemon_boot_id !== bootId &&
        (await hasOwnedDisposalProof(ctx, binding))
      )
        await applyOwnedDisposalProof(ctx, conversation, head, binding, now);
    }
  }
  return true;
}
