import {
  admitLiveOnDevice,
  type AdmissionGrant,
  type AdmissionRoute,
} from "./session-admission.state";
import { isCounted } from "./session-nesting.rules";
import {
  deviceWakesOnUse,
  isReservedDevice,
} from "@codecast/cloud-hosts/cloudPlacement";
import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import {
  AGENT_MODEL_CONFIG,
  findModelOption,
  modelAgentKey,
} from "@codecast/agent-clients/agentClients";
import {
  OWNED_RUNTIMES,
  isOwnedAgent,
  isValidWorktreeName,
  type OwnedAgent,
} from "@codecast/agent-clients/executionBinding";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { DEVICE_ONLINE_MS } from "../deviceRouting";
import { enqueueLegacyStartSession, ownDevice } from "../devices";
import { initializeFencedExecutionInDb } from "../executionBindings";
import { enqueuePendingMessage } from "../pendingMessages";
import { EXECUTION_PROTOCOL_CAPABILITIES } from "./execution-binding.validators";
import { registeredDaemonBoot } from "./execution-daemon.state";
import { executionBinding, executionHead } from "./execution-binding.state";
import { storedIsolation } from "./execution-binding.validators";
import { patchConversationLifecycle } from "./sessionStatusWriter";

export type OwnedEnrollmentOutcome = "enrolled" | "skipped" | "failed";

export const OWNED_LAUNCH_FAILURE_PREFIX = "Owned launch failed: ";

type Boot = Awaited<ReturnType<typeof registeredDaemonBoot>>;
type LaunchDevice = NonNullable<Awaited<ReturnType<typeof ownDevice>>>;
type LaunchTarget =
  | { kind: "legacy" }
  | { kind: "fail"; message: string }
  | { kind: "owned"; daemonBootId: string };

export function launchTarget(
  device: LaunchDevice | null,
  agent: string,
  row: Boot,
  now: number,
): LaunchTarget {
  if (!device)
    return {
      kind: "fail",
      message: "No machine is available for this session",
    };
  if (
    !isOwnedAgent(agent) ||
    device.is_remote ||
    isReservedDevice(device) ||
    deviceWakesOnUse(device)
  )
    return { kind: "legacy" };
  const machine = device.label ?? device.hostname ?? device.device_id;
  if (now - device.last_seen >= DEVICE_ONLINE_MS)
    return { kind: "fail", message: `${machine} is offline` };
  const entry = row?.agent_statuses.find(
    ({ agent: name }: { agent: string }) => agent === name,
  );
  if (!entry)
    return {
      kind: "fail",
      message: `The daemon on ${machine} has not reported its agents yet`,
    };
  if (entry.status === "probing")
    return {
      kind: "fail",
      message: `Checking the ${agent} version on ${machine}`,
    };
  if (entry.status !== "owned") {
    const detail = entry.message ?? `${agent} is ${entry.status}`;
    return {
      kind: "fail",
      message: `${OWNED_LAUNCH_FAILURE_PREFIX}${detail}${entry.status === "failed" ? ". The daemon retries the check." : ""}`,
    };
  }
  return { kind: "owned", daemonBootId: row.daemon_boot_id };
}

type LocalEnrollment = {
  outcome: OwnedEnrollmentOutcome;
  route?: AdmissionRoute;
};

async function enrollFreshOwnedRuntime(
  ctx: Pick<MutationCtx, "db">,
  userId: Id<"users">,
  agent: OwnedAgent,
  conversationId: Id<"conversations">,
  launch: {
    project_path?: string;
    git_root?: string;
    target_device_id?: string;
    owner_device_id?: string;
    freshPlacement?: AdmissionGrant;
    isolated?: boolean;
    worktree_name?: string;
    stable_mode?: string;
    stable_exclude?: string[];
    model?: string;
    effort?: string;
    cc_account?: string;
    codex_account?: string;
  },
  now: number,
): Promise<LocalEnrollment> {
  if (!launch.project_path?.trim()) return { outcome: "skipped" };
  const row = await ctx.db.get(conversationId);
  if (!row) return { outcome: "skipped" };
  const route = await admitLiveOnDevice(ctx, row, {
    kind: "route",
    target: launch.target_device_id,
    routing: { projectPath: launch.project_path, gitRoot: launch.git_root },
  });
  const target = route.device;
  const device = target ? await ownDevice(ctx, userId, target) : null;
  const boot = target ? await registeredDaemonBoot(ctx, userId, target) : null;
  const decision = launchTarget(device, agent, boot, now);
  if (decision.kind === "legacy") return { outcome: "skipped", route };
  if (decision.kind === "fail" || !target) {
    await patchConversationLifecycle(ctx, conversationId, {
      session_error:
        decision.kind === "fail"
          ? decision.message
          : "No machine is available for this session",
      status: "completed",
    });
    return { outcome: "failed" };
  }

  if (
    launch.worktree_name !== undefined &&
    !isValidWorktreeName(launch.worktree_name)
  ) {
    const conv = await ctx.db.get(conversationId);
    await patchConversationLifecycle(ctx, conversationId, {
      session_error: `${OWNED_LAUNCH_FAILURE_PREFIX}Invalid worktree name: ${launch.worktree_name}`,
      ...(conv && !conv.persistent ? { status: "completed" as const } : {}),
    });
    return { outcome: "failed" };
  }

  const ccAccount = launch.cc_account;
  const codexAccount = launch.codex_account;

  const person = await ctx.db.get(userId);
  const defaultModel = launch.model ?? person?.default_models?.[agent];
  const model = defaultModel && findModelOption(agent, defaultModel)?.cliAlias;
  const isolation =
    launch.isolated ||
    launch.worktree_name ||
    ccAccount ||
    codexAccount ||
    launch.stable_mode ||
    launch.stable_exclude?.length
      ? {
          ...(launch.isolated ? { isolated: true } : {}),
          ...(launch.worktree_name
            ? { worktreeName: launch.worktree_name }
            : {}),
          ...(ccAccount ? { ccAccount } : {}),
          ...(codexAccount ? { codexAccount } : {}),
          ...(launch.stable_mode ? { stableMode: launch.stable_mode } : {}),
          ...(launch.stable_exclude?.length
            ? { stableExclude: launch.stable_exclude }
            : {}),
        }
      : undefined;
  await admitLiveOnDevice(ctx, row, {
    kind: "start",
    target,
    freshPlacement: launch.freshPlacement,
  });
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
      daemonBootId: decision.daemonBootId,
      requiredCapabilities: [
        ...EXECUTION_PROTOCOL_CAPABILITIES,
        STEER_BATON_CAPABILITY,
      ],
      protocolVersion: 1,
    },
  });
  return { outcome: "enrolled" };
}

export async function launchDispatchedSession(
  ctx: Pick<MutationCtx, "db">,
  args: {
    userId: Id<"users">;
    runnerUserId: Id<"users">;
    conversationId: Id<"conversations">;
    freshPlacement: AdmissionGrant;
    daemonType: Parameters<typeof enqueueLegacyStartSession>[2]["agentType"];
    projectPath?: string;
    gitRoot?: string;
    createdAt: number;
    model?: string;
    effort?: string;
    definition?: Parameters<typeof enqueueLegacyStartSession>[2]["definition"];
    handThread: boolean;
    opts: {
      isolated?: boolean;
      worktree_name?: string;
      target_device_id?: string;
      stable_mode?: string;
      stable_exclude?: string[];
      cc_account?: string;
      codex_account?: string;
    };
  },
): Promise<OwnedEnrollmentOutcome> {
  const {
    userId,
    runnerUserId,
    conversationId,
    freshPlacement,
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
  let route: AdmissionRoute | undefined;
  if (
    isOwnedAgent(daemonType) &&
    runnerUserId === userId &&
    !definition &&
    !handThread
  ) {
    const enrollment = await enrollFreshOwnedRuntime(
      ctx,
      userId,
      daemonType,
      conversationId,
      {
        ...opts,
        project_path: projectPath,
        git_root: gitRoot,
        model,
        effort,
        freshPlacement,
      },
      createdAt,
    );
    if (enrollment.outcome !== "skipped") return enrollment.outcome;
    route = enrollment.route;
  }
  await enqueueLegacyStartSession(ctx, runnerUserId, {
    conversationId,
    freshPlacement,
    route,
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
    ccAccount: opts.cc_account,
    codexAccount: opts.codex_account,
    ...(opts.stable_mode ? { stableMode: opts.stable_mode } : {}),
    ...(opts.stable_exclude?.length
      ? { stableExclude: opts.stable_exclude }
      : {}),
    ...(definition ? { definition } : {}),
  });
  return "skipped";
}

type FreshLaunch = Parameters<typeof enqueueLegacyStartSession>[2];

export async function enrollLocalOwnedLaunch(
  ctx: Pick<MutationCtx, "db">,
  runner: Id<"users">,
  start: FreshLaunch,
  opts?: { human?: boolean; conversation?: Doc<"conversations"> | null },
): Promise<LocalEnrollment> {
  if (
    !isOwnedAgent(start.agentType) ||
    (start.callerUserId && start.callerUserId !== runner) ||
    start.definition
  )
    return { outcome: "skipped" };

  const current =
    opts && "conversation" in opts
      ? opts.conversation
      : await ctx.db.get(start.conversationId);
  if (current?.cloud_placement === "pending") return { outcome: "skipped" };
  const gitRoot = start.gitRoot ?? current?.git_root;
  const enrollment = await enrollFreshOwnedRuntime(
    ctx,
    runner,
    start.agentType,
    start.conversationId,
    {
      project_path: start.projectPath ?? current?.project_path ?? gitRoot,
      git_root: gitRoot ?? undefined,
      owner_device_id: current?.owner_device_id,
      freshPlacement: start.freshPlacement,
      target_device_id: start.targetDeviceId ?? undefined,
      isolated: start.isolated,
      worktree_name: start.worktreeName,
      stable_mode: start.stableMode,
      stable_exclude: start.stableExclude,
      model: start.model,
      effort: start.effort,
      cc_account: start.ccAccount,
      codex_account: start.codexAccount,
    },
    Date.now(),
  );
  if (enrollment.outcome === "enrolled" && start.prompt?.trim()) {
    const conversation = await ctx.db.get(start.conversationId);
    if (conversation?.execution_protocol_state === "fenced") {
      await enqueuePendingMessage(ctx, conversation, runner, {
        content: start.prompt,
        client_id: launchPromptId(conversation, "start"),
        ...(opts?.human !== undefined ? { human: opts.human } : {}),
      });
    }
  }
  return enrollment;
}

export async function launchFencedSuccessor(
  ctx: Pick<MutationCtx, "db">,
  runner: Id<"users">,
  start: FreshLaunch & { recoveryPrompt?: string },
  conversation?: Doc<"conversations"> | null,
): Promise<OwnedEnrollmentOutcome | undefined> {
  if (conversation === undefined)
    conversation = await ctx.db.get(start.conversationId);
  if (!conversation?.execution_protocol_state) return;
  const now = start.createdAt ?? Date.now();
  const head = await executionHead(ctx, start.conversationId, "work");
  const current =
    head &&
    (await executionBinding(ctx, start.conversationId, head.current_epoch));
  const target =
    start.targetDeviceId ??
    current?.owner_device_id ??
    conversation.owner_device_id;
  const device = target ? await ownDevice(ctx, runner, target) : null;
  const boot = target ? await registeredDaemonBoot(ctx, runner, target) : null;
  const decision = launchTarget(device, start.agentType, boot, now);
  if (
    decision.kind !== "owned" ||
    !target ||
    !isOwnedAgent(start.agentType) ||
    !head ||
    !current ||
    head.protocol_state !== "fenced" ||
    target !== current.owner_device_id
  ) {
    const machine =
      device?.label ?? device?.hostname ?? target ?? "the requested machine";
    await ctx.db.patch(start.conversationId, {
      session_error:
        decision.kind === "fail"
          ? decision.message
          : `This session runs on the owned runtime and cannot move to ${start.agentType} on ${machine}`,
    });
    return "failed";
  }
  if (
    head.pending_epoch !== undefined ||
    (head.successor_intent?.expected_current_epoch === head.current_epoch &&
      head.successor_intent &&
      head.successor_intent.status !== "activated")
  ) {
    await ctx.db.patch(start.conversationId, {
      session_error: "A previous run change is still in progress",
    });
    return "failed";
  }
  if (!isCounted(conversation)) {
    await admitLiveOnDevice(ctx, conversation, {
      kind: "revive",
      target,
      patch: {
        status: "active",
        inbox_killed_at: undefined,
        inbox_dismissed_at: undefined,
        execution_stopped: undefined,
      },
    });
  } else if (conversation.execution_stopped) {
    await patchConversationLifecycle(ctx, conversation._id, {
      execution_stopped: undefined,
    });
  }
  const retirements = await ctx.db
    .query("pending_worktree_retirements")
    .withIndex("by_conversation", (q) =>
      q.eq("conversation_id", conversation._id),
    )
    .collect();
  for (const retirement of retirements) await ctx.db.delete(retirement._id);
  const isolation = {
    isolated: start.isolated ?? current.isolation?.isolated,
    worktreeName: start.worktreeName ?? current.isolation?.worktree_name,
    stableMode: start.stableMode ?? current.isolation?.stable_mode,
    stableExclude: start.stableExclude ?? current.isolation?.stable_exclude,
    ccAccount: start.ccAccount ?? current.isolation?.cc_account,
    codexAccount: start.codexAccount ?? current.isolation?.codex_account,
  };
  const sameAgent = start.agentType === current.requested_agent;
  const efforts = AGENT_MODEL_CONFIG[modelAgentKey(start.agentType)]?.efforts;
  const effort = start.effort ?? current.effort;
  await ctx.db.patch(head._id, {
    successor_intent: {
      intent_id: `launch:${start.conversationId}:${current.configuration_revision + 1}`,
      request_id: start.requestId,
      requested_by_user_id: start.callerUserId ?? runner,
      expected_current_epoch: head.current_epoch,
      kind: "restart",
      policy: "drain-current",
      ...(start.recoveryPrompt === undefined
        ? {}
        : { recovery_prompt: start.recoveryPrompt }),
      requested_agent: start.agentType,
      transport: OWNED_RUNTIMES[start.agentType].transport,
      project_path: start.projectPath || start.gitRoot || current.project_path,
      isolation: storedIsolation(isolation),
      configuration_revision: current.configuration_revision + 1,
      model: start.model
        ? findModelOption(start.agentType, start.model)?.cliAlias
        : sameAgent
          ? current.model
          : undefined,
      effort:
        effort && (sameAgent || efforts?.includes(effort)) ? effort : undefined,
      owner_device_id: target,
      protocol_version: head.protocol_version,
      required_capabilities: current.required_capabilities,
      status: "pending",
      created_at: now,
    },
    updated_at: now,
  });
  return "enrolled";
}

export async function enqueueFreshLocalSession(
  ctx: Pick<MutationCtx, "db">,
  runner: Id<"users">,
  start: FreshLaunch,
  opts?: { human?: boolean },
): Promise<OwnedEnrollmentOutcome> {
  if (start.background)
    await ctx.db.patch(start.conversationId, { start_priority: "background" });
  const conversation = await ctx.db.get(start.conversationId);
  const successor = await launchFencedSuccessor(
    ctx,
    runner,
    start,
    conversation,
  );
  if (successor !== undefined) return successor;
  const { outcome, route } = await enrollLocalOwnedLaunch(ctx, runner, start, {
    ...opts,
    conversation,
  });
  if (outcome !== "skipped") return outcome;
  await enqueueLegacyStartSession(
    ctx,
    runner,
    { ...start, route },
    conversation,
  );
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
