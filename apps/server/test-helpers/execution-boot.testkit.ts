import {
  OWNED_AGENTS,
  type OwnedAgent,
} from "@codecast/agent-clients/executionBinding";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  markDaemonReconciled,
  registerExecutionDaemonBootInDb,
  registeredDaemonBoot,
  startExecutionDaemonBootInDb,
} from "../convex/lib/execution-boot.state";
import type { DbCtx } from "../convex/lib/execution-binding.state";
import type { serverTest } from "./database.testkit";

type FixtureStatuses = {
  owned_agents?: readonly OwnedAgent[];
  unsupported_agents?: readonly { agent: OwnedAgent; message: string }[];
};

export function fixtureAgentStatuses(input: FixtureStatuses) {
  return OWNED_AGENTS.map((agent) => {
    const unsupported = input.unsupported_agents?.find(
      (entry) => entry.agent === agent,
    );
    if (unsupported)
      return {
        agent,
        status: "unsupported" as const,
        message: unsupported.message,
      };
    return {
      agent,
      status: input.owned_agents?.includes(agent)
        ? ("owned" as const)
        : ("failed" as const),
    };
  });
}

export async function registerFixtureBoot(
  t: Pick<ReturnType<typeof serverTest>, "mutation" | "run">,
  input: FixtureStatuses & {
    owner_device_id: string;
    daemon_boot_id: string;
    api_token: string;
  },
) {
  const identity = {
    owner_device_id: input.owner_device_id,
    daemon_boot_id: input.daemon_boot_id,
    api_token: input.api_token,
  };
  const { boot_number } = await t.mutation(
    api.executionBindings.startExecutionDaemonBoot,
    identity,
  );
  const registration_seq = await t.run(async ({ db }) => {
    const rows = (await db
      .query("execution_daemon_boots" as never)
      .collect()) as unknown as Array<{
      owner_device_id: string;
      boot_number: number;
      registration_seq: number;
    }>;
    return (
      1 +
      (rows.find(
        (row) =>
          row.owner_device_id === input.owner_device_id &&
          row.boot_number === boot_number,
      )?.registration_seq ?? 0)
    );
  });
  const result = await t.mutation(
    api.executionBindings.registerExecutionDaemonBoot,
    {
      ...identity,
      boot_number,
      registration_seq,
      agent_statuses: fixtureAgentStatuses(input),
    },
  );
  if (result.status === "accepted") {
    await t.mutation(internal.edgeOwnedLaunch.confirmBootReconciliation, {
      bearer: input.api_token,
      machine: input.owner_device_id,
      boot: input.daemon_boot_id,
    });
  }
  return result;
}

export async function registerFixtureBootInDb(
  ctx: DbCtx,
  userId: Id<"users">,
  input: {
    ownerDeviceId: string;
    daemonBootId: string;
    now: number;
    ownedAgents?: readonly OwnedAgent[];
    unsupportedAgents?: FixtureStatuses["unsupported_agents"];
  },
) {
  const { boot_number: bootNumber } = await startExecutionDaemonBootInDb(
    ctx,
    userId,
    input,
  );
  const row = await registeredDaemonBoot(ctx, userId, input.ownerDeviceId);
  const result = await registerExecutionDaemonBootInDb(ctx, userId, {
    ...input,
    bootNumber,
    registrationSeq: row.registration_seq + 1,
    agentStatuses: fixtureAgentStatuses({
      owned_agents: input.ownedAgents,
      unsupported_agents: input.unsupportedAgents,
    }),
  });
  await markDaemonReconciled(
    ctx,
    userId,
    input.ownerDeviceId,
    input.daemonBootId,
    input.now,
  );
  return result;
}

export async function fixtureExecutionWork(
  t: Pick<ReturnType<typeof serverTest>, "query">,
  args: import("convex/server").FunctionArgs<
    typeof api.executionBindings.listExecutionWork
  >,
) {
  return (await t.query(api.executionBindings.listExecutionWork, args)).work;
}

export function remoteLaunchDevice(userId: string, deviceId = "fixture-host") {
  return {
    _id: `device-${userId}-${deviceId}`,
    user_id: userId,
    device_id: deviceId,
    is_remote: true,
    last_seen: Date.now() - 10_000,
  };
}

export function ownedBootRow(
  userId: string,
  deviceId = "fixture-host",
  agents: readonly OwnedAgent[] = ["claude", "codex"],
) {
  return {
    _id: `boot-${userId}-${deviceId}`,
    user_id: userId,
    owner_device_id: deviceId,
    daemon_boot_id: `${deviceId}-boot`,
    boot_number: 1,
    registration_seq: 1,
    registered_at: Date.now() - 10_000,
    reconciled_at: Date.now() - 10_000,
    agent_statuses: agents.map((agent) => ({
      agent,
      status: "owned" as const,
    })),
  };
}
