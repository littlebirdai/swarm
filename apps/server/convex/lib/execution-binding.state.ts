import { endExecutionRun } from "./edge/runEvents";
import { endApprovalRun, fencedApprovalRunId } from "./approval-run.state";
import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import {
  ownedRuntimeHandle,
  type ReadyBinding,
} from "@codecast/agent-clients/executionBinding";
import {
  abortOwnedMoveOnStop,
  requireNoDeviceMove,
} from "./edge/device-move.state";
import type { Doc, Id } from "../_generated/dataModel";
import {
  fail,
  type TargetInput,
  validateTargetInput,
  strictConversationAgent,
  storedIsolation,
  normalizedCapabilities,
  wireIsolation,
  capabilitiesEqual,
  sameDefinitionPolicy,
  storedDefinitionPolicy,
  wireDefinitionPolicy,
} from "./execution-binding.validators";
import { isTerminalDeliveryState } from "./executionQueue";
import {
  hasNonterminalDelivery,
  legacyPendingRows,
  oldestNonterminal,
} from "./execution-queue.reads";

export type DbCtx = { db: any };

type RestartReceipt = NonNullable<
  Doc<"conversation_execution_heads">["restart_request_ids"]
>[number];

export function recordOwnedRestartReceipt(
  ctx: DbCtx,
  head: Pick<
    Doc<"conversation_execution_heads">,
    "_id" | "restart_request_ids"
  >,
  receipt: RestartReceipt,
) {
  return ctx.db.patch(head._id, {
    restart_request_ids: [...(head.restart_request_ids ?? []), receipt].slice(
      -16,
    ),
  });
}

export async function setCurrentExecutionEpoch(
  ctx: DbCtx,
  head: Pick<
    Doc<"conversation_execution_heads">,
    "_id" | "conversation_id" | "current_epoch" | "successor_intent"
  >,
  epoch: number | undefined,
) {
  if (head.current_epoch === epoch) return;
  if (head.current_epoch !== undefined) {
    await endApprovalRun(ctx, head.conversation_id, "epoch_changed", {
      runId: fencedApprovalRunId(head.current_epoch),
    });
  }
  await ctx.db.patch(head._id, {
    current_epoch: epoch,
    ...(head.successor_intent?.status !== "activated" &&
    head.successor_intent?.expected_current_epoch !== epoch
      ? { successor_intent: undefined }
      : {}),
  });
}

export async function insertFencedExecutionHead(
  ctx: DbCtx,
  userId: Id<"users">,
  {
    conversationId,
    target,
    now,
    epoch = 1,
    protocolState = "fenced",
  }: {
    conversationId: Id<"conversations">;
    target: Pick<TargetInput, "protocolVersion">;
    epoch?: number;
    protocolState?: "adopting" | "fenced";
    now: number;
  },
) {
  const headId = await ctx.db.insert("conversation_execution_heads", {
    conversation_id: conversationId,
    owner_user_id: userId,
    protocol_state: protocolState,
    protocol_version: target.protocolVersion,
    admission_epoch: epoch,
    next_conversation_sequence: 1,
    next_nonterminal_sequence: 1,
    created_at: now,
    updated_at: now,
  });
  await setCurrentExecutionEpoch(
    ctx,
    {
      _id: headId,
      conversation_id: conversationId,
    },
    epoch,
  );
}

export async function executionHead(
  ctx: DbCtx,
  conversationId: Id<"conversations">,
  mode?: "work",
): Promise<any | null> {
  const rows = await ctx.db
    .query("conversation_execution_heads")
    .withIndex("by_conversation", (q: any) =>
      q.eq("conversation_id", conversationId),
    )
    .collect();
  if (rows.length > 1)
    fail(
      "EXECUTION_PROTOCOL_INVARIANT",
      "conversation has multiple execution heads",
    );
  if (mode === "work") requireNoDeviceMove(rows[0] ?? null);
  return rows[0] ?? null;
}

export async function executionBinding(
  ctx: DbCtx,
  conversationId: Id<"conversations">,
  epoch: number,
): Promise<any | null> {
  const rows = await ctx.db
    .query("execution_bindings")
    .withIndex("by_conversation_epoch", (q: any) =>
      q.eq("conversation_id", conversationId).eq("epoch", epoch),
    )
    .collect();
  if (rows.length > 1) {
    fail(
      "EXECUTION_PROTOCOL_INVARIANT",
      `conversation has multiple bindings for epoch ${epoch}`,
    );
  }
  return rows[0] ?? null;
}

export async function nextExecutionEpoch(
  ctx: DbCtx,
  conversationId: Id<"conversations">,
) {
  const last = await ctx.db
    .query("execution_bindings")
    .withIndex("by_conversation_epoch", (q: any) =>
      q.eq("conversation_id", conversationId),
    )
    .order("desc")
    .first();
  return (last?.epoch ?? 0) + 1;
}

export async function requireOwnedConversation(
  ctx: DbCtx,
  conversationId: Id<"conversations">,
  userId: Id<"users">,
): Promise<any> {
  const conversation = await ctx.db.get(conversationId);
  if (!conversation)
    fail("CONVERSATION_NOT_FOUND", "conversation does not exist");
  if (String(conversation.user_id) !== String(userId)) {
    fail(
      "EXECUTION_NOT_OWNER",
      "only the account that runs the conversation may control execution",
    );
  }
  return conversation;
}

export async function insertRequestedBinding(
  ctx: DbCtx,
  conversation: any,
  epoch: number,
  input: TargetInput,
  now: number,
  authorizedAgent = strictConversationAgent(conversation.agent_type),
): Promise<Id<"execution_bindings">> {
  validateTargetInput(input);
  if (authorizedAgent !== input.requestedAgent) {
    fail(
      "EXECUTION_TARGET_MISMATCH",
      "execution target must match the conversation's authoritative strict agent family",
    );
  }
  const existing = await executionBinding(ctx, conversation._id, epoch);
  if (existing)
    fail("EXECUTION_EPOCH_ALREADY_EXISTS", `epoch ${epoch} already exists`);

  return await ctx.db.insert("execution_bindings", {
    conversation_id: conversation._id,
    epoch,
    owner_user_id: conversation.user_id,
    owner_device_id: input.ownerDeviceId,
    daemon_boot_id: input.daemonBootId,
    requested_agent: input.requestedAgent,
    transport: input.transport,
    project_path: input.projectPath,
    isolation: storedIsolation(input.isolation),
    configuration_revision: input.configurationRevision,
    model: input.model,
    effort: input.effort,
    definition_policy: storedDefinitionPolicy(input.definition),
    protocol_version: input.protocolVersion,
    required_capabilities: normalizedCapabilities(input.requiredCapabilities),
    state: "requested" as const,
    created_at: now,
    updated_at: now,
  });
}

export function bindingTargetMatches(
  binding: any,
  input: TargetInput,
): boolean {
  return (
    binding.requested_agent === input.requestedAgent &&
    binding.transport === input.transport &&
    binding.project_path === input.projectPath &&
    JSON.stringify(wireIsolation(binding.isolation) ?? null) ===
      JSON.stringify(input.isolation ?? null) &&
    binding.configuration_revision === input.configurationRevision &&
    binding.model === input.model &&
    binding.effort === input.effort &&
    sameDefinitionPolicy(binding.definition_policy, input.definition) &&
    binding.owner_device_id === input.ownerDeviceId &&
    binding.daemon_boot_id === input.daemonBootId &&
    binding.protocol_version === input.protocolVersion &&
    capabilitiesEqual(
      binding.required_capabilities ?? [],
      input.requiredCapabilities,
    )
  );
}

export async function fencedMessages(
  ctx: DbCtx,
  conversationId: Id<"conversations">,
): Promise<Doc<"pending_messages">[]> {
  const messages: Doc<"pending_messages">[] = await ctx.db
    .query("pending_messages")
    .withIndex("by_conversation_id", (q: any) =>
      q.eq("conversation_id", conversationId),
    )
    .collect();
  return messages.filter(
    (message) => message.delivery_protocol_version !== undefined,
  );
}

export async function pendingRowsByStatus(
  ctx: DbCtx,
  conversationId: Id<"conversations">,
): Promise<Doc<"pending_messages">[]> {
  const statuses = [
    "pending",
    "held",
    "injected",
    "failed",
    "undeliverable",
  ] as const;
  const rows = await Promise.all(
    statuses.map((status) =>
      ctx.db
        .query("pending_messages")
        .withIndex("by_conversation_status", (q: any) =>
          q.eq("conversation_id", conversationId).eq("status", status),
        )
        .collect(),
    ),
  );
  return rows.flat();
}

export async function cancelUnstartedOldEpoch(
  ctx: DbCtx,
  head: any,
  currentEpoch: number,
  now: number,
): Promise<{ cancelled: number; remaining: number }> {
  const MAX_CANCELLATIONS_PER_ACTIVATION = 128;
  const messages = (
    await pendingRowsByStatus(ctx, head.conversation_id)
  ).filter(
    (message) =>
      message.delivery_protocol_version !== undefined &&
      message.conversation_sequence !== undefined &&
      message.execution_epoch === currentEpoch &&
      message.conversation_sequence <= head.cancelled_through_sequence &&
      !isTerminalDeliveryState(message.delivery_status),
  );
  const batch = messages
    .sort(
      (left, right) =>
        left.conversation_sequence! - right.conversation_sequence!,
    )
    .slice(0, MAX_CANCELLATIONS_PER_ACTIVATION);
  let cancelled = 0;
  for (const message of batch) {
    if (
      message.delivery_status === "delivery-started" ||
      message.delivery_status === "ambiguous"
    ) {
      fail(
        "ACTIVE_DELIVERY_PREVENTS_EPOCH_ACTIVATION",
        `message ${String(message._id)} has a started or ambiguous effect`,
      );
    }
    if (message.delivery_status === "claimed") {
      const attempt = message.active_delivery_attempt_id
        ? await ctx.db.get(message.active_delivery_attempt_id)
        : null;
      if (!attempt || attempt.state !== "claimed") {
        fail(
          "DELIVERY_SLOT_INVARIANT",
          "claimed message lacks its claimed attempt",
        );
      }
      await ctx.db.patch(attempt._id, {
        state: "cancelled-by-supersession" as const,
        completed_at: now,
      });
    } else if (message.delivery_status !== "pending") {
      fail(
        "DELIVERY_SLOT_INVARIANT",
        `cannot cancel old-epoch message in state ${String(message.delivery_status)}`,
      );
    }
    await ctx.db.patch(message._id, {
      delivery_status: "cancelled-by-supersession" as const,
      active_delivery_attempt_id: undefined,
      status: "cancelled" as const,
    });
    cancelled += 1;
  }
  if (
    head.active_delivery_state === "claimed" &&
    batch.some(
      (row) =>
        row.active_delivery_attempt_id === head.active_delivery_attempt_id,
    )
  ) {
    await ctx.db.patch(head._id, {
      active_delivery_attempt_id: undefined,
      active_delivery_state: undefined,
      updated_at: now,
    });
  }
  return { cancelled, remaining: messages.length - batch.length };
}

export async function advanceNonterminalHead(
  ctx: DbCtx,
  head: any,
  now: number,
): Promise<number> {
  const first = await oldestNonterminal(ctx, head);
  const next = first?.conversation_sequence ?? head.next_conversation_sequence;
  await ctx.db.patch(head._id, {
    next_nonterminal_sequence: next,
    updated_at: now,
  });
  return next;
}

export async function clearPendingFlagIfQuiet(
  ctx: DbCtx,
  conversationId: Id<"conversations">,
): Promise<void> {
  if (await hasNonterminalDelivery(ctx, conversationId)) return;
  for (const status of [
    "pending",
    "held",
    "injected",
    "failed",
    "undeliverable",
  ] as const) {
    if (await legacyPendingRows(ctx, conversationId, status).first()) return;
  }
  await ctx.db.patch(conversationId, { has_pending_messages: false });
}

export function bindingEvidenceWire(binding: any): any {
  if (
    !binding.operation_id ||
    !binding.actual_agent ||
    !binding.runtime_id ||
    !binding.handle ||
    binding.applied_configuration_revision === undefined ||
    !binding.capabilities
  ) {
    fail(
      "READY_BINDING_INCOMPLETE",
      "ready binding is missing required evidence",
    );
  }
  if (binding.requested_agent !== binding.actual_agent) {
    fail(
      "REQUESTED_ACTUAL_AGENT_MISMATCH",
      "binding evidence changed agent family",
    );
  }
  return {
    conversationId: String(binding.conversation_id),
    epoch: binding.epoch,
    requestedAgent: binding.requested_agent,
    actualAgent: binding.actual_agent,
    transport: binding.transport,
    handle: binding.handle,
    ownerDeviceId: binding.owner_device_id,
    daemonBootId: binding.daemon_boot_id,
    runtimeId: binding.runtime_id,
    operationId: binding.operation_id,
    appliedConfigurationRevision: binding.applied_configuration_revision,
    protocolVersion: binding.protocol_version,
    capabilities: binding.capabilities,
    ...(binding.launch?.multi_agent !== undefined && {
      launch: binding.launch,
    }),
  };
}

export function readyBindingWire(binding: any): any {
  if (binding.state !== "ready") {
    fail("READY_BINDING_INCOMPLETE", "binding is not ready");
  }
  return bindingEvidenceWire(binding);
}

export function executionRequestWire(binding: any): any {
  return {
    target: {
      conversationId: String(binding.conversation_id),
      epoch: binding.epoch,
      requestedAgent: binding.requested_agent,
      transport: binding.transport,
      projectPath: binding.project_path,
      isolation: wireIsolation(binding.isolation),
    },
    configuration: {
      revision: binding.configuration_revision,
      model: binding.model,
      effort: binding.effort,
      definition: wireDefinitionPolicy(binding.definition_policy),
    },
    ownerDeviceId: binding.owner_device_id,
    daemonBootId: binding.daemon_boot_id,
    requiredCapabilities: binding.required_capabilities,
    protocolVersion: binding.protocol_version,
    trigger: "recovery" as const,
  };
}

export function watchesOwnedInbox(
  head: Pick<Doc<"conversation_execution_heads">, "current_epoch">,
  bindings: readonly { state: string; binding?: ReadyBinding }[],
  ownedAgents: readonly string[],
  currentBootId: string | undefined,
): boolean {
  return bindings.some(({ binding, state }) => {
    if (
      state !== "ready" ||
      binding === undefined ||
      !binding.capabilities.includes(STEER_BATON_CAPABILITY) ||
      binding.epoch !== head.current_epoch
    )
      return false;
    const owned = ownedRuntimeHandle(
      binding.actualAgent,
      binding.transport,
      binding.handle,
    );
    return (
      owned !== undefined &&
      (binding.daemonBootId === currentBootId || ownedAgents.includes(owned))
    );
  });
}

export async function requestOwnedRunStop(
  ctx: DbCtx,
  conversationId: Id<"conversations">,
  retireWorktree: boolean,
): Promise<boolean> {
  const head = await executionHead(ctx, conversationId);
  if (!head || head.protocol_state !== "fenced") return false;
  const conversation = retireWorktree ? await ctx.db.get(conversationId) : null;
  let owned = false;
  if (head.successor_intent && head.successor_intent.status !== "activated")
    await ctx.db.patch(head._id, { successor_intent: undefined });
  for (const epoch of [head.current_epoch, head.pending_epoch]) {
    if (epoch === undefined) continue;
    const binding = await executionBinding(ctx, conversationId, epoch);
    if (!binding?.required_capabilities.includes(STEER_BATON_CAPABILITY))
      continue;
    owned = true;
    await endExecutionRun(ctx, conversationId, epoch, "kill", Date.now());
    if (
      !retireWorktree ||
      (!binding.isolation?.isolated && !binding.isolation?.worktree_name)
    )
      continue;
    const name = binding.isolation.worktree_name ?? `cc-${conversationId}`;
    const target = `${binding.project_path.replace(/[\\/]+$/u, "")}/.codecast/worktrees/${name}`;
    const worktreePath =
      epoch === head.current_epoch
        ? (conversation?.worktree_path ?? target)
        : target;
    const existing = await ctx.db
      .query("pending_worktree_retirements")
      .withIndex("by_owner_device_key", (q: any) =>
        q
          .eq("owner_user_id", binding.owner_user_id)
          .eq("owner_device_id", binding.owner_device_id)
          .eq("conversation_id", conversationId)
          .eq("worktree_path", worktreePath),
      )
      .unique();
    if (!existing)
      await ctx.db.insert("pending_worktree_retirements", {
        owner_user_id: binding.owner_user_id,
        owner_device_id: binding.owner_device_id,
        conversation_id: conversationId,
        worktree_path: worktreePath,
        project_path: binding.project_path,
        worktree_name: name,
        epoch,
      });
  }
  if (owned && head.device_move)
    await abortOwnedMoveOnStop(ctx, head, Date.now());
  return owned;
}
