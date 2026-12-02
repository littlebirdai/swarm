import {
  admitLiveOnDevice,
  type AdmissionGrant,
  type AdmissionRoute,
} from "./session-admission.state";
import { isCounted } from "./session-nesting.rules";
import { deviceWakesOnUse } from "@codecast/cloud-hosts/cloudPlacement";
import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import {
  AGENT_MODEL_CONFIG,
  findModelOption,
  fromConvexAgentType,
  modelAgentKey,
  type AgentClientId,
} from "@codecast/agent-clients/agentClients";
import {
  OWNED_RUNTIMES,
  isOwnedAgent,
  isValidWorktreeName,
} from "@codecast/agent-clients/executionBinding";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { ownDevice } from "../devices";
import { DEVICE_ONLINE_MS, pathUnderRoot } from "../deviceRouting";
import { activeTokenProfile } from "../ccAccountsShared";
import { findSharedCheckoutOccupant, parkOnCloudHost } from "../cloudPlacement";
import { checkoutInUseMessage } from "@codecast/cloud-hosts/cloudWorkspace";
import type { AgentDefinitionSpec } from "@codecast/agents/agentDefinitions";
import { initializeFencedExecutionInDb } from "../executionBindings";
import { enqueuePendingMessage } from "../pendingMessages";
import { requestRemoteWake } from "../cloudWake";
import { EXECUTION_PROTOCOL_CAPABILITIES } from "./execution-binding.validators";
import { registeredDaemonBoot } from "./execution-daemon.state";
import { executionBinding, executionHead } from "./execution-binding.state";
import {
  definitionPolicyFromSpec,
  storedDefinitionPolicy,
  storedIsolation,
} from "./execution-binding.validators";
import { patchConversationLifecycle } from "./sessionStatusWriter";

export type OwnedEnrollmentOutcome = "enrolled" | "skipped" | "failed";

export const OWNED_LAUNCH_FAILURE_PREFIX = "Owned launch failed: ";

type Boot = Awaited<ReturnType<typeof registeredDaemonBoot>>;
type LaunchDevice = NonNullable<Awaited<ReturnType<typeof ownDevice>>>;
type LaunchTarget =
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
  const machine = device.label ?? device.hostname ?? device.device_id;
  if (!isOwnedAgent(agent))
    return {
      kind: "fail",
      message: `${OWNED_LAUNCH_FAILURE_PREFIX}${agent} cannot run as an owned session on ${machine}`,
    };
  if (!deviceWakesOnUse(device) && now - device.last_seen >= DEVICE_ONLINE_MS)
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

export type FreshLaunch = {
  conversationId: Id<"conversations">;
  agentType: AgentClientId;
  requestId?: string;
  projectPath?: string | null;
  gitRoot?: string | null;
  targetDeviceId?: string | null;
  sessionId?: string;
  isolated?: boolean;
  worktreeName?: string;
  prompt?: string;
  createdAt?: number;
  model?: string;
  effort?: string;
  ccAccount?: string;
  codexAccount?: string;
  stableMode?: string;
  stableExclude?: string[];
  definition?: AgentDefinitionSpec;
  callerUserId?: Id<"users"> | null;
  freshPlacement?: AdmissionGrant;
  route?: AdmissionRoute;
  background?: boolean;
};

type LocalEnrollment = { outcome: OwnedEnrollmentOutcome };

function machineName(device: LaunchDevice) {
  return device.label ?? device.hostname ?? device.device_id;
}

async function failFreshLaunch(
  ctx: Pick<MutationCtx, "db">,
  conversationId: Id<"conversations">,
  message: string,
  keepOpen = false,
): Promise<LocalEnrollment> {
  await patchConversationLifecycle(ctx, conversationId, {
    session_error: message,
    ...(keepOpen ? {} : { status: "completed" as const }),
  });
  return { outcome: "failed" };
}

async function checkoutOccupied(
  ctx: Pick<MutationCtx, "db">,
  runner: Id<"users">,
  device: LaunchDevice,
  conversationId: Id<"conversations">,
  projectPath: string,
) {
  if (
    !deviceWakesOnUse(device) ||
    !(device.local_project_roots ?? []).some((root: string) =>
      pathUnderRoot(projectPath, root),
    )
  )
    return null;
  const occupant = await findSharedCheckoutOccupant(
    ctx,
    runner,
    device.device_id,
    {
      projectPath,
      excludeId: conversationId.toString(),
      merging: true,
    },
  );
  return occupant ? checkoutInUseMessage(projectPath, occupant) : null;
}

async function launchModel(
  ctx: Pick<MutationCtx, "db">,
  runner: Id<"users">,
  conversation: Doc<"conversations">,
  agent: AgentClientId,
  requested: string | undefined,
) {
  if (requested) return findModelOption(agent, requested)?.cliAlias;
  const person = await ctx.db.get(runner);
  const preferred = person?.default_models?.[agent];
  const alias = preferred && findModelOption(agent, preferred)?.cliAlias;
  if (alias && !conversation.model)
    await ctx.db.patch(conversation._id, {
      model: agent === "claude" ? `claude-${preferred}` : preferred,
    });
  return alias || undefined;
}

async function launchClaudeAccount(
  ctx: Pick<MutationCtx, "db">,
  conversation: Doc<"conversations">,
  agent: AgentClientId,
  device: LaunchDevice,
  requested: string | undefined,
  now: number,
) {
  if (requested || agent !== "claude") return requested;
  const profile = activeTokenProfile(device.cc_accounts, now);
  if (
    profile &&
    (conversation.cc_account !== profile ||
      conversation.cc_account_auto !== true)
  )
    await ctx.db.patch(conversation._id, {
      cc_account: profile,
      cc_account_auto: true,
    });
  return profile;
}

function launchIsolation(start: FreshLaunch, ccAccount: string | undefined) {
  const isolated = start.isolated ?? start.definition?.isolated;
  const isolation = {
    ...(isolated ? { isolated: true } : {}),
    ...(start.worktreeName ? { worktreeName: start.worktreeName } : {}),
    ...(ccAccount ? { ccAccount } : {}),
    ...(start.codexAccount ? { codexAccount: start.codexAccount } : {}),
    ...(start.stableMode ? { stableMode: start.stableMode } : {}),
    ...(start.stableExclude?.length
      ? { stableExclude: start.stableExclude }
      : {}),
  };
  return Object.keys(isolation).length > 0 ? isolation : undefined;
}

async function enrollFreshOwnedRuntime(
  ctx: Pick<MutationCtx, "db">,
  runner: Id<"users">,
  start: FreshLaunch,
  now: number,
): Promise<LocalEnrollment> {
  const conversationId = start.conversationId;
  const row = await ctx.db.get(conversationId);
  if (!row || row.cloud_placement === "pending") return { outcome: "skipped" };
  const agent = fromConvexAgentType(start.agentType);
  const gitRoot = start.gitRoot?.trim() || row.git_root || undefined;
  const requestedPath =
    start.projectPath?.trim() || row.project_path?.trim() || gitRoot;
  const cloudTarget = await admitLiveOnDevice(ctx, row, {
    kind: "route-cloud",
    callerUserId: start.callerUserId ?? runner,
    runnerUserId: runner,
    conversation: row,
    target: start.targetDeviceId,
    paths: [gitRoot, requestedPath],
  });
  if (cloudTarget) {
    await parkOnCloudHost(ctx, runner, row, cloudTarget, {
      projectPath: requestedPath ?? null,
      gitRoot: gitRoot ?? null,
    });
    return { outcome: "skipped" };
  }
  const route = await admitLiveOnDevice(ctx, row, {
    kind: "route",
    target: start.targetDeviceId ?? undefined,
    routing: { projectPath: requestedPath, gitRoot },
  });
  const target = route.device;
  const device = target ? await ownDevice(ctx, runner, target) : null;
  const boot = target ? await registeredDaemonBoot(ctx, runner, target) : null;
  const decision = launchTarget(device, agent, boot, now);
  if (decision.kind === "fail" || !target || !device || !isOwnedAgent(agent))
    return failFreshLaunch(
      ctx,
      conversationId,
      decision.kind === "fail"
        ? decision.message
        : "No machine is available for this session",
    );
  const projectPath = requestedPath ?? device.local_project_roots?.[0];
  if (!projectPath)
    return failFreshLaunch(
      ctx,
      conversationId,
      `${OWNED_LAUNCH_FAILURE_PREFIX}No project folder is known for this session on ${machineName(device)}`,
    );
  const occupied = await checkoutOccupied(
    ctx,
    runner,
    device,
    conversationId,
    projectPath,
  );
  if (occupied) {
    await ctx.db.patch(conversationId, {
      session_error: occupied,
      updated_at: now,
    });
    return { outcome: "failed" };
  }
  if (
    start.worktreeName !== undefined &&
    !isValidWorktreeName(start.worktreeName)
  )
    return failFreshLaunch(
      ctx,
      conversationId,
      `${OWNED_LAUNCH_FAILURE_PREFIX}Invalid worktree name: ${start.worktreeName}`,
      row.persistent === true,
    );

  const model = await launchModel(
    ctx,
    runner,
    row,
    agent,
    start.model ?? start.definition?.model,
  );
  const ccAccount = await launchClaudeAccount(
    ctx,
    row,
    agent,
    device,
    start.ccAccount,
    now,
  );
  const isolation = launchIsolation(start, ccAccount);
  await admitLiveOnDevice(ctx, row, {
    kind: "start",
    route: start.route,
    target,
    freshPlacement: start.freshPlacement,
  });
  await initializeFencedExecutionInDb(ctx, runner, {
    conversationId,
    now,
    target: {
      requestedAgent: agent,
      transport: OWNED_RUNTIMES[agent].transport,
      projectPath,
      ...(isolation ? { isolation } : {}),
      model,
      effort: start.effort ?? start.definition?.effort,
      definition: definitionPolicyFromSpec(start.definition),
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
  if (deviceWakesOnUse(device))
    await requestRemoteWake(ctx, await ctx.db.get(conversationId));
  return { outcome: "enrolled" };
}

export async function launchDispatchedSession(
  ctx: Pick<MutationCtx, "db">,
  args: {
    userId: Id<"users">;
    runnerUserId: Id<"users">;
    conversationId: Id<"conversations">;
    freshPlacement: AdmissionGrant;
    daemonType: AgentClientId;
    projectPath?: string;
    gitRoot?: string;
    createdAt: number;
    model?: string;
    effort?: string;
    definition?: AgentDefinitionSpec;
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
  const { outcome } = await enrollLocalOwnedLaunch(ctx, args.runnerUserId, {
    conversationId: args.conversationId,
    freshPlacement: args.freshPlacement,
    agentType: args.daemonType,
    projectPath: args.projectPath,
    gitRoot: args.gitRoot,
    createdAt: args.createdAt,
    callerUserId: args.userId,
    isolated: args.opts.isolated,
    worktreeName: args.opts.worktree_name,
    targetDeviceId: args.opts.target_device_id,
    model: args.model,
    effort: args.effort,
    ccAccount: args.opts.cc_account,
    codexAccount: args.opts.codex_account,
    stableMode: args.opts.stable_mode,
    stableExclude: args.opts.stable_exclude,
    definition: args.definition,
  });
  return outcome;
}

export async function enrollLocalOwnedLaunch(
  ctx: Pick<MutationCtx, "db">,
  runner: Id<"users">,
  start: FreshLaunch,
  opts?: { human?: boolean },
): Promise<LocalEnrollment> {
  const enrollment = await enrollFreshOwnedRuntime(
    ctx,
    runner,
    start,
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
  const decision = launchTarget(
    device,
    fromConvexAgentType(start.agentType),
    boot,
    now,
  );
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
      definition_policy:
        storedDefinitionPolicy(definitionPolicyFromSpec(start.definition)) ??
        current.definition_policy,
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
  const { outcome } = await enrollLocalOwnedLaunch(ctx, runner, start, opts);
  return outcome;
}

export function launchPromptId(
  conversation: Doc<"conversations"> | null,
  source: string,
) {
  return conversation?.execution_protocol_state === "fenced"
    ? `launch:${source}:${conversation._id}`
    : undefined;
}
