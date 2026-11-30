import {
  deviceWakesOnUse,
  isReservedDevice,
} from "@codecast/cloud-hosts/cloudPlacement";
import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import { findModelOption } from "@codecast/agent-clients/agentClients";
import {
  OWNED_RUNTIMES,
  isOwnedAgent,
  isValidWorktreeName,
  type OwnedAgent,
} from "@codecast/agent-clients/executionBinding";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { activeTokenProfile } from "../ccAccountsShared";
import { DEVICE_ONLINE_MS } from "../deviceRouting";
import { enqueueStartSession, ownDevice, resolveOwnerDevice } from "../devices";
import { initializeFencedExecutionInDb } from "../executionBindings";
import { enqueuePendingMessage } from "../pendingMessages";
import { EXECUTION_PROTOCOL_CAPABILITIES } from "./execution-binding.validators";
import {
  bootOwnsAgent,
  bootUnsupportedAgentMessage,
  registeredDaemonBoot,
} from "./execution-daemon.state";
import { patchConversationLifecycle } from "./sessionStatusWriter";

export type OwnedEnrollmentOutcome = "enrolled" | "skipped" | "failed";

export const OWNED_LAUNCH_FAILURE_PREFIX = "Owned launch failed: ";

export async function enrollFreshOwnedRuntime(
  ctx: Pick<MutationCtx, "db">,
  userId: Id<"users">,
  agent: OwnedAgent,
  conversationId: Id<"conversations">,
  launch: {
    project_path?: string;
    git_root?: string;
    target_device_id?: string;
    isolated?: boolean;
    worktree_name?: string;
    stable_mode?: string;
    stable_exclude?: string[];
    model?: string;
    effort?: string;
    cc_account?: string;
  },
  now: number,
): Promise<OwnedEnrollmentOutcome> {
  if (!launch.project_path?.trim()) return "skipped";
  const target = await resolveOwnerDevice(ctx, userId, {
    projectPath: launch.project_path,
    gitRoot: launch.git_root,
    targetDeviceId: launch.target_device_id,
  });
  if (!target) return "skipped";
  const device = await ownDevice(ctx, userId, target);
  if (
    !device ||
    device.is_remote ||
    isReservedDevice(device) ||
    deviceWakesOnUse(device) ||
    now - device.last_seen >= DEVICE_ONLINE_MS
  )
    return "skipped";

  const boot = await registeredDaemonBoot(ctx, userId, target);
  const unsupportedMessage = bootUnsupportedAgentMessage(boot, agent);
  if (unsupportedMessage) {
    const conv = await ctx.db.get(conversationId);
    await patchConversationLifecycle(ctx, conversationId, {
      session_error: `${OWNED_LAUNCH_FAILURE_PREFIX}${unsupportedMessage}`,
      ...(conv && !conv.persistent ? { status: "completed" as const } : {}),
    });
    return "failed";
  }
  if (!bootOwnsAgent(boot, agent)) return "skipped";

  if (
    launch.worktree_name !== undefined &&
    !isValidWorktreeName(launch.worktree_name)
  ) {
    const conv = await ctx.db.get(conversationId);
    await patchConversationLifecycle(ctx, conversationId, {
      session_error: `${OWNED_LAUNCH_FAILURE_PREFIX}Invalid worktree name: ${launch.worktree_name}`,
      ...(conv && !conv.persistent ? { status: "completed" as const } : {}),
    });
    return "failed";
  }

  let ccAccount = launch.cc_account;
  if (!ccAccount && agent === "claude") {
    ccAccount = activeTokenProfile(device.cc_accounts, now);
    const conv = ccAccount ? await ctx.db.get(conversationId) : null;
    if (
      ccAccount &&
      conv &&
      !conv.cc_account &&
      (conv.cc_account !== ccAccount || conv.cc_account_auto !== true)
    ) {
      await ctx.db.patch(conversationId, {
        cc_account: ccAccount,
        cc_account_auto: true,
      });
    }
  }

  const person = await ctx.db.get(userId);
  const defaultModel = launch.model ?? person?.default_models?.[agent];
  const model = defaultModel && findModelOption(agent, defaultModel)?.cliAlias;
  const isolation =
    launch.isolated ||
    launch.worktree_name ||
    ccAccount ||
    launch.stable_mode ||
    launch.stable_exclude?.length
      ? {
          ...(launch.isolated ? { isolated: true } : {}),
          ...(launch.worktree_name
            ? { worktreeName: launch.worktree_name }
            : {}),
          ...(ccAccount ? { ccAccount } : {}),
          ...(launch.stable_mode ? { stableMode: launch.stable_mode } : {}),
          ...(launch.stable_exclude?.length
            ? { stableExclude: launch.stable_exclude }
            : {}),
        }
      : undefined;
  await initializeFencedExecutionInDb(ctx, userId, {
    conversationId,
    now,
    target: {
      requestedAgent: agent,
      transport: OWNED_RUNTIMES[agent].transport,
      projectPath: launch.project_path,
      ...(isolation ? { isolation } : {}),
      model: model || undefined,
      effort: launch.effort,
      configurationRevision: 1,
      ownerDeviceId: target,
      daemonBootId: boot.daemon_boot_id,
      requiredCapabilities: [
        ...EXECUTION_PROTOCOL_CAPABILITIES,
        STEER_BATON_CAPABILITY,
      ],
      protocolVersion: 1,
    },
  });
  return "enrolled";
}

export async function launchDispatchedSession(
  ctx: Pick<MutationCtx, "db">,
  args: {
    userId: Id<"users">;
    runnerUserId: Id<"users">;
    conversationId: Id<"conversations">;
    daemonType: Parameters<typeof enqueueStartSession>[2]["agentType"];
    projectPath?: string;
    gitRoot?: string;
    createdAt: number;
    model?: string;
    effort?: string;
    definition?: Parameters<typeof enqueueStartSession>[2]["definition"];
    handThread: boolean;
    opts: {
      isolated?: boolean;
      worktree_name?: string;
      target_device_id?: string;
      stable_mode?: string;
      stable_exclude?: string[];
    };
  },
): Promise<OwnedEnrollmentOutcome> {
  const {
    userId,
    runnerUserId,
    conversationId,
    daemonType,
    projectPath,
    gitRoot,
    createdAt,
    model,
    effort,
    definition,
    handThread,
    opts,
  } = args;
  if (
    isOwnedAgent(daemonType) &&
    runnerUserId === userId &&
    !definition &&
    !handThread
  ) {
    const outcome = await enrollFreshOwnedRuntime(
      ctx,
      userId,
      daemonType,
      conversationId,
      { ...opts, project_path: projectPath, git_root: gitRoot, model, effort },
      createdAt,
    );
    if (outcome !== "skipped") return outcome;
  }
  await enqueueStartSession(ctx, runnerUserId, {
    conversationId,
    agentType: daemonType,
    projectPath,
    gitRoot,
    createdAt,
    callerUserId: userId,
    ...(opts.isolated ? { isolated: true } : {}),
    ...(opts.worktree_name ? { worktreeName: opts.worktree_name } : {}),
    ...(opts.target_device_id ? { targetDeviceId: opts.target_device_id } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(opts.stable_mode ? { stableMode: opts.stable_mode } : {}),
    ...(opts.stable_exclude?.length
      ? { stableExclude: opts.stable_exclude }
      : {}),
    ...(definition ? { definition } : {}),
  });
  return "skipped";
}

type FreshLaunch = Parameters<typeof enqueueStartSession>[2];

export async function enrollLocalOwnedLaunch(
  ctx: Pick<MutationCtx, "db">,
  runner: Id<"users">,
  start: FreshLaunch,
  opts?: { human?: boolean },
): Promise<OwnedEnrollmentOutcome> {
  if (
    !isOwnedAgent(start.agentType) ||
    (start.callerUserId && start.callerUserId !== runner) ||
    start.definition
  )
    return "skipped";

  const outcome = await enrollFreshOwnedRuntime(
    ctx,
    runner,
    start.agentType,
    start.conversationId,
    {
      project_path: start.projectPath || start.gitRoot || undefined,
      git_root: start.gitRoot || undefined,
      target_device_id: start.targetDeviceId ?? undefined,
      isolated: start.isolated,
      worktree_name: start.worktreeName,
      stable_mode: start.stableMode,
      stable_exclude: start.stableExclude,
      model: start.model,
      effort: start.effort,
      cc_account: start.ccAccount,
    },
    Date.now(),
  );
  if (outcome === "enrolled" && start.prompt?.trim()) {
    const conversation = await ctx.db.get(start.conversationId);
    if (conversation?.execution_protocol_state === "fenced") {
      await enqueuePendingMessage(ctx, conversation, runner, {
        content: start.prompt,
        client_id: launchPromptId(conversation, "start"),
        ...(opts?.human !== undefined ? { human: opts.human } : {}),
      });
    }
  }
  return outcome;
}

export async function enqueueFreshLocalSession(
  ctx: Pick<MutationCtx, "db">,
  runner: Id<"users">,
  start: FreshLaunch,
  opts?: { human?: boolean },
): Promise<OwnedEnrollmentOutcome> {
  const outcome = await enrollLocalOwnedLaunch(ctx, runner, start, opts);
  if (outcome !== "skipped") return outcome;
  await enqueueStartSession(ctx, runner, start);
  return "skipped";
}

export function launchPromptId(
  conversation: Doc<"conversations"> | null,
  source: string,
) {
  return conversation?.execution_protocol_state === "fenced"
    ? `launch:${source}:${conversation._id}`
    : undefined;
}
