import { toConvexAgentType } from "@codecast/agent-clients/agentClients";
import {
  FENCED_EXECUTION_PROTOCOL_VERSION,
  FENCED_RUNTIME_CAPABILITIES,
  OWNED_RUNTIMES,
  isOwnedAgent,
} from "@codecast/agent-clients/executionBinding";
import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import {
  transitionWatchAdopt,
  type WatchAdoptResult,
} from "@codecast/sessions/watch-adopt-state";
import { v, ConvexError } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { DEVICE_ONLINE_MS } from "./deviceRouting";
import { authenticateExecutionDaemonScope } from "./executionBindings";
import { mutation, query, type QueryCtx, type MutationCtx } from "./functions";
import { requireAccessibleConversation } from "./lib/access";
import { requireUser } from "./lib/auth";
import { endExecutionRun, seedEventRun } from "./lib/edge/runEvents";
import {
  executionBinding,
  executionRequestWire,
  insertFencedExecutionHead,
  insertRequestedBinding,
} from "./lib/execution-binding.state";
import {
  ownedAgentsOf,
  registeredDaemonBoot,
} from "./lib/execution-boot.state";
import type { TargetInput } from "./lib/execution-binding.validators";
import { runnerDeviceOf } from "./lib/runnerDevice";
import {
  isReadyOwnedBinding,
  remoteInputAdmission,
  watchAdoptAuthority,
} from "./lib/watch-adopt.state";
import { isConversationOwner } from "./privacy";

type AdoptReadCtx = Pick<QueryCtx, "db">;
type AdoptWriteCtx = Pick<MutationCtx, "db">;

type AdoptionAuthority = Awaited<ReturnType<typeof watchAdoptAuthority>>;

async function offeredAgents(
  ctx: AdoptReadCtx,
  conversation: Doc<"conversations">,
) {
  const deviceId = conversation.owner_device_id;
  if (!deviceId || !conversation.project_path?.trim()) return [];
  const device = await runnerDeviceOf(ctx, conversation);
  if (!device || Date.now() - device.last_seen >= DEVICE_ONLINE_MS) return [];
  const boot = await registeredDaemonBoot(ctx, conversation.user_id, deviceId);
  return ownedAgentsOf(boot);
}

async function persistTransition(
  ctx: AdoptWriteCtx,
  conversation: Doc<"conversations">,
  result: WatchAdoptResult,
  requestedBy = conversation.watch_adopt?.requested_by,
) {
  if (!result.ok) return { ok: false as const, error: result.error };
  const { phase, adoptEpoch, targetAgent, targetTransport, failureReason } =
    result.state;
  await ctx.db.patch(conversation._id, {
    watch_adopt: {
      phase,
      adopt_epoch: adoptEpoch,
      target_agent: targetAgent,
      target_transport: targetTransport,
      failure_reason: failureReason,
      requested_by: requestedBy,
      updated_at: Date.now(),
    },
  });
  return { ok: true as const, state: result.state };
}

function canRetireAdoption(
  conversation: Doc<"conversations">,
  authority: AdoptionAuthority,
) {
  const { binding, head } = authority;
  return (
    head?.protocol_state === "adopting" &&
    conversation.execution_protocol_state === undefined &&
    (!binding || binding.epoch === head.current_epoch)
  );
}

function retiredBindingPatch(binding: Doc<"execution_bindings">, now: number) {
  switch (binding.state) {
    case "requested":
      return {
        state: "stopped" as const,
        pre_ready_disposition: "no-runtime-proven" as const,
        stopped_reason: "Adoption ended",
        updated_at: now,
      };
    case "starting":
    case "start-ambiguous":
      return {
        state: "quarantined" as const,
        pre_ready_disposition: "runtime-quarantined" as const,
        suspected_runtime_id:
          binding.suspected_runtime_id ?? binding.runtime_id,
        stopped_reason: "Adoption ended",
        updated_at: now,
      };
    case "ready":
      return {
        state: "stopped" as const,
        stopped_reason: "Adoption ended",
        updated_at: now,
      };
    case "start-failed-before-effect":
    case "stopped":
    case "quarantined":
      return null;
  }
}

async function retireAdoption(
  ctx: AdoptWriteCtx,
  conversation: Doc<"conversations">,
  authority: AdoptionAuthority,
) {
  if (!canRetireAdoption(conversation, authority)) return;
  const { binding, head } = authority;
  if (!head) return;
  const now = Date.now();
  if (binding) {
    const patch = retiredBindingPatch(binding, now);
    if (patch) await ctx.db.patch(binding._id, patch);
    await endExecutionRun(
      ctx,
      conversation._id,
      binding.epoch,
      "Adoption ended",
      now,
    );
  }
  await ctx.db.delete(head._id);
}

export const getAdoptState = query({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, { conversation_id }) => {
    const userId = await requireUser(ctx);
    const conversation: Doc<"conversations"> =
      await requireAccessibleConversation(ctx, userId, conversation_id);
    const authority = await watchAdoptAuthority(ctx, conversation);
    const { state, head, closed } = authority;
    const isOwner = await isConversationOwner(ctx, userId, conversation);
    return {
      _id: conversation_id,
      state,
      canInjectRemoteInput: await remoteInputAdmission(
        ctx,
        conversation,
        authority,
      ),
      offeredOwnedAgents:
        isOwner &&
        (!head || canRetireAdoption(conversation, authority)) &&
        !closed
          ? await offeredAgents(ctx, conversation)
          : [],
      canDismiss: isOwner,
    };
  },
});

type AdoptRequest = {
  conversation_id: Id<"conversations">;
  target_agent: string;
  target_transport: string;
  retry?: boolean;
};

export async function requestAdoptAs(
  ctx: AdoptWriteCtx,
  userId: Id<"users">,
  args: AdoptRequest,
) {
  const conversation: Doc<"conversations"> =
    await requireAccessibleConversation(ctx, userId, args.conversation_id);
  const actorAuthorized = await isConversationOwner(ctx, userId, conversation);
  const authority = await watchAdoptAuthority(ctx, conversation);
  const offered =
    actorAuthorized &&
    (!authority.head || canRetireAdoption(conversation, authority)) &&
    !authority.closed
      ? await offeredAgents(ctx, conversation)
      : [];
  const target = args.target_agent;
  const transport = args.target_transport;
  const transition = transitionWatchAdopt(authority.state, {
    type: args.retry ? "retry_adopt" : "request_adopt",
    targetAgent: target,
    targetTransport: transport,
    offeredOwnedAgents: offered,
    actorAuthorized,
  });
  if (
    transition.ok &&
    isOwnedAgent(target) &&
    OWNED_RUNTIMES[target].transport !== transport
  )
    return { ok: false as const, error: "unsupported_transport" as const };
  const result = await persistTransition(ctx, conversation, transition, userId);
  if (result.ok) await retireAdoption(ctx, conversation, authority);
  return result;
}

export const requestAdopt = mutation({
  args: {
    conversation_id: v.id("conversations"),
    target_agent: v.string(),
    target_transport: v.string(),
    retry: v.optional(v.boolean()),
  },
  handler: async (ctx, args) =>
    requestAdoptAs(ctx, await requireUser(ctx), args),
});

export async function dismissAdoptFailureAs(
  ctx: AdoptWriteCtx,
  userId: Id<"users">,
  conversation_id: Id<"conversations">,
) {
  const conversation: Doc<"conversations"> =
    await requireAccessibleConversation(ctx, userId, conversation_id);
  const { state } = await watchAdoptAuthority(ctx, conversation);
  return persistTransition(
    ctx,
    conversation,
    transitionWatchAdopt(state, {
      type: "dismiss_failure",
      actorAuthorized: await isConversationOwner(ctx, userId, conversation),
    }),
  );
}

export const dismissAdoptFailure = mutation({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, { conversation_id }) =>
    dismissAdoptFailureAs(ctx, await requireUser(ctx), conversation_id),
});

const daemonScope = {
  api_token: v.string(),
  owner_device_id: v.string(),
  daemon_boot_id: v.string(),
};
const daemonCallback = {
  ...daemonScope,
  conversation_id: v.id("conversations"),
  adopt_epoch: v.number(),
};

type DaemonScope = {
  api_token: string;
  owner_device_id: string;
  daemon_boot_id: string;
};

async function adoptionBootAuthority(
  ctx: AdoptReadCtx,
  args: DaemonScope,
  conversationId?: Id<"conversations">,
) {
  const { userId, deviceId } = await authenticateExecutionDaemonScope(
    ctx,
    args.api_token,
    conversationId
      ? {
          conversation_id: conversationId,
          owner_device_id: args.owner_device_id,
        }
      : args.owner_device_id,
    true,
  );
  const boot = await registeredDaemonBoot(ctx, userId, args.owner_device_id);
  return {
    userId,
    current:
      deviceId === args.owner_device_id &&
      boot?.daemon_boot_id === args.daemon_boot_id,
    reconciled: boot?.reconciled_at !== undefined,
  };
}

async function daemonAdoption(
  ctx: AdoptWriteCtx,
  args: DaemonScope & { conversation_id: Id<"conversations"> },
) {
  const { userId, current, reconciled } = await adoptionBootAuthority(
    ctx,
    args,
    args.conversation_id,
  );
  if (!current) throw new ConvexError({ code: "unauthorized" });
  if (!reconciled) throw new ConvexError({ code: "boot_reconciling" });
  const conversation = await ctx.db.get(args.conversation_id);
  if (
    !conversation ||
    conversation.user_id !== userId ||
    conversation.owner_device_id !== args.owner_device_id
  )
    throw new ConvexError({ code: "unauthorized" });
  const authority = await watchAdoptAuthority(ctx, conversation);
  return { conversation, authority };
}

export const listAdoptions = query({
  args: daemonScope,
  handler: async (ctx, args) => {
    const { userId, current, reconciled } = await adoptionBootAuthority(
      ctx,
      args,
    );
    if (!current || !reconciled) return [];
    const rows = await Promise.all(
      (["adopt_requested", "adopting"] as const).map((phase) =>
        ctx.db
          .query("conversations")
          .withIndex("by_device_adopt_phase", (q) =>
            q
              .eq("user_id", userId)
              .eq("owner_device_id", args.owner_device_id)
              .eq("watch_adopt.phase", phase),
          )
          .take(32),
      ),
    );
    return rows.flatMap((batch) =>
      batch.flatMap((row) =>
        row.watch_adopt
          ? [
              {
                conversationId: row._id,
                adoptEpoch: row.watch_adopt.adopt_epoch,
              },
            ]
          : [],
      ),
    );
  },
});

export const claimAdopt = mutation({
  args: daemonCallback,
  handler: async (ctx, args) => {
    const { conversation, authority } = await daemonAdoption(ctx, args);
    const event = {
      type: "daemon_claimed",
      adoptEpoch: args.adopt_epoch,
    } as const;
    const transition = transitionWatchAdopt(authority.state, event);
    if (authority.closed && args.adopt_epoch === authority.state.adoptEpoch) {
      await retireAdoption(ctx, conversation, authority);
      await persistTransition(
        ctx,
        conversation,
        transitionWatchAdopt(authority.state, {
          type: "session_closed",
        }),
      );
      return { ok: false as const, error: "session_closed" };
    }
    if (!transition.ok) {
      const { binding } = authority;
      if (
        transition.error === "invalid_phase" &&
        authority.state.phase === "adopting" &&
        binding?.epoch === args.adopt_epoch &&
        binding.daemon_boot_id === args.daemon_boot_id &&
        !authority.closed
      ) {
        return { ok: true as const, request: executionRequestWire(binding) };
      }
      if (
        transition.error === "invalid_phase" &&
        authority.state.phase === "adopting"
      )
        return { ok: false as const, error: "adopt_boot_changed" };
      return { ok: false as const, error: transition.error };
    }
    const { targetAgent, targetTransport } = transition.state;
    const owner = conversation.watch_adopt?.requested_by;
    if (!owner || !(await isConversationOwner(ctx, owner, conversation)))
      return { ok: false as const, error: "adopt_owner_changed" };
    if (
      authority.closed ||
      authority.head ||
      !targetAgent ||
      !isOwnedAgent(targetAgent) ||
      !conversation.project_path ||
      !(await offeredAgents(ctx, conversation)).includes(targetAgent) ||
      OWNED_RUNTIMES[targetAgent].transport !== targetTransport
    )
      return { ok: false as const, error: "no_owned_channel" };
    const now = Date.now();
    const epoch = args.adopt_epoch;
    const target: TargetInput = {
      requestedAgent: targetAgent,
      transport: OWNED_RUNTIMES[targetAgent].transport,
      projectPath: conversation.project_path,
      ownerDeviceId: args.owner_device_id,
      daemonBootId: args.daemon_boot_id,
      configurationRevision: 1,
      protocolVersion: FENCED_EXECUTION_PROTOCOL_VERSION,
      requiredCapabilities: [
        ...FENCED_RUNTIME_CAPABILITIES,
        STEER_BATON_CAPABILITY,
      ],
    };
    await insertFencedExecutionHead(ctx, conversation.user_id, {
      conversationId: conversation._id,
      target,
      epoch,
      protocolState: "adopting",
      now,
    });
    const binding = await insertRequestedBinding(
      ctx,
      conversation,
      epoch,
      target,
      now,
      targetAgent,
    );
    await seedEventRun(ctx, binding, conversation, epoch, now);
    await persistTransition(ctx, conversation, transition);
    return {
      ok: true as const,
      request: executionRequestWire(
        await executionBinding(ctx, conversation._id, epoch),
      ),
    };
  },
});

export const completeAdopt = mutation({
  args: { ...daemonCallback, binding_epoch: v.number() },
  handler: async (ctx, args) => {
    const { conversation, authority } = await daemonAdoption(ctx, args);
    const { head, binding, state } = authority;
    const event = {
      type: "owned_ready",
      adoptEpoch: args.adopt_epoch,
      bindingEpoch: args.binding_epoch,
    } as const;
    const result = transitionWatchAdopt(state, event);
    if (!result.ok) return { ok: false as const, error: result.error };
    if (
      authority.closed ||
      head?.protocol_state !== "adopting" ||
      !binding ||
      binding.epoch !== args.binding_epoch ||
      binding.epoch !== args.adopt_epoch ||
      binding.owner_device_id !== args.owner_device_id ||
      binding.daemon_boot_id !== args.daemon_boot_id ||
      binding.requested_agent !== state.targetAgent ||
      binding.transport !== state.targetTransport ||
      !isReadyOwnedBinding(binding)
    )
      return { ok: false as const, error: "invalid_binding_epoch" };
    await ctx.db.patch(head._id, {
      protocol_state: "fenced",
      updated_at: Date.now(),
    });
    await ctx.db.patch(conversation._id, {
      execution_protocol_state: "fenced",
      execution_protocol_version: binding.protocol_version,
      agent_type: toConvexAgentType(binding.requested_agent),
    });
    return persistTransition(ctx, conversation, result);
  },
});

export const failAdopt = mutation({
  args: { ...daemonCallback, reason: v.string() },
  handler: async (ctx, args) => {
    const { conversation, authority } = await daemonAdoption(ctx, args);
    const { binding } = authority;
    if (authority.closed && args.adopt_epoch === authority.state.adoptEpoch) {
      await retireAdoption(ctx, conversation, authority);
      await persistTransition(
        ctx,
        conversation,
        transitionWatchAdopt(authority.state, { type: "session_closed" }),
      );
      return { ok: false as const, error: "session_closed" };
    }
    const event = {
      type: "adopt_failed",
      adoptEpoch: args.adopt_epoch,
      reason:
        args.reason.trim().slice(0, 240) || "Owned session could not start",
    } as const;
    const transition = transitionWatchAdopt(authority.state, event);
    if (!transition.ok) return { ok: false as const, error: transition.error };
    if (
      binding?.state === "ready" &&
      binding.daemon_boot_id === args.daemon_boot_id &&
      !authority.closed
    )
      return { ok: false as const, error: "binding_ready" };
    await retireAdoption(ctx, conversation, authority);
    return persistTransition(ctx, conversation, transition);
  },
});
