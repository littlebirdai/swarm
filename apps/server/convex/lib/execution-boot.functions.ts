import { v } from "convex/values";
import { mutation } from "../functions";
import { authenticateExecutionDaemonScope } from "../executionBindings";
import { fail } from "./execution-binding.validators";
import { ownedAgentValidator } from "./edge/execution.validators";
import {
  registerExecutionDaemonBootInDb,
  startExecutionDaemonBootInDb,
} from "./execution-boot.state";

const bootIdentity = {
  owner_device_id: v.string(),
  daemon_boot_id: v.string(),
  api_token: v.string(),
};

export const startExecutionDaemonBoot = mutation({
  args: bootIdentity,
  handler: async (ctx, args) => {
    const { userId } = await authenticateExecutionDaemonScope(
      ctx,
      args.api_token,
      args.owner_device_id,
    );
    return startExecutionDaemonBootInDb(ctx, userId, {
      ownerDeviceId: args.owner_device_id,
      daemonBootId: args.daemon_boot_id,
      now: Date.now(),
    });
  },
});

export const registerExecutionDaemonBoot = mutation({
  args: {
    ...bootIdentity,
    boot_number: v.number(),
    registration_seq: v.number(),
    agent_statuses: v.array(
      v.object({
        agent: ownedAgentValidator,
        status: v.union(
          v.literal("probing"),
          v.literal("owned"),
          v.literal("unsupported"),
          v.literal("failed"),
        ),
        message: v.optional(v.string()),
      }),
    ),
  },
  handler: async (ctx, args) => {
    const { userId, deviceId } = await authenticateExecutionDaemonScope(
      ctx,
      args.api_token,
      args.owner_device_id,
    );
    if (
      deviceId !== args.owner_device_id &&
      args.agent_statuses.some(({ status }) => status === "owned")
    )
      fail(
        "EXECUTION_BINDING_FENCE_MISMATCH",
        "Only a device daemon can offer owned sessions",
      );
    return registerExecutionDaemonBootInDb(ctx, userId, {
      ownerDeviceId: args.owner_device_id,
      daemonBootId: args.daemon_boot_id,
      bootNumber: args.boot_number,
      registrationSeq: args.registration_seq,
      agentStatuses: args.agent_statuses,
      now: Date.now(),
    });
  },
});
