import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import { isConversationSafetyBlocked } from "../conversationSafety";
import {
  authorizeMoveBinding,
  type MoveBindingCredential,
} from "./edge/device-move-transition.state";
import { fail, requireNonEmpty } from "./execution-binding.validators";
import { isTerminalDeliveryState } from "./executionQueue";
import type { Doc, Id } from "../_generated/dataModel";
import { requeueDeliveryBeforeEffect } from "./delivery-slot.state";
import { endExecutionRun, seedEventRun } from "./edge/runEvents";
import {
  advanceNonterminalHead,
  executionHead,
  executionRequestWire,
  insertRequestedBinding,
  nextExecutionEpoch,
  pendingRowsByStatus,
  executionBinding,
  requireOwnedConversation,
  setCurrentExecutionEpoch,
  type DbCtx,
} from "./execution-binding.state";
import { isConversationExecutionStopped } from "./sessionStarts";

type Head = Doc<"conversation_execution_heads">;
type Binding = Doc<"execution_bindings">;
type Conversation = Doc<"conversations">;

export async function hasOwnedDisposalProof(ctx: DbCtx, binding: Binding) {
  if (
    binding.state === "stopped" ||
    binding.state === "start-failed-before-effect" ||
    binding.pre_ready_disposition ||
    binding.quarantine_stopped_at !== undefined
  )
    return true;
  const boot = await ctx.db
    .query("execution_daemon_boots")
    .withIndex("by_user_device", (q: any) =>
      q
        .eq("user_id", binding.owner_user_id)
        .eq("owner_device_id", binding.owner_device_id),
    )
    .unique();
  const previous = await ctx.db
    .query("execution_daemon_boot_allocations")
    .withIndex("by_boot", (q: any) =>
      q
        .eq("user_id", binding.owner_user_id)
        .eq("owner_device_id", binding.owner_device_id)
        .eq("daemon_boot_id", binding.daemon_boot_id),
    )
    .unique();
  return (
    boot?.reconciled_at !== undefined &&
    previous !== null &&
    boot.boot_number > previous.boot_number
  );
}

export async function mintExecutionEpoch(
  ctx: DbCtx,
  conversation: Conversation,
  head: Head,
  binding: Binding,
  now: number,
  cause: "stop" | "recovery",
  warn = false,
) {
  const epoch = await nextExecutionEpoch(ctx, conversation._id);
  const request = executionRequestWire(binding);
  const newBinding = await insertRequestedBinding(
    ctx,
    conversation,
    epoch,
    {
      requestedAgent: request.target.requestedAgent,
      transport: request.target.transport,
      projectPath: request.target.projectPath,
      isolation: request.target.isolation,
      configurationRevision: request.configuration.revision,
      model: request.configuration.model,
      effort: request.configuration.effort,
      definition: request.configuration.definition,
      ownerDeviceId: request.ownerDeviceId,
      daemonBootId: request.daemonBootId,
      requiredCapabilities: request.requiredCapabilities,
      protocolVersion: request.protocolVersion,
    },
    now,
  );
  if (
    cause === "stop" &&
    conversation.inbox_killed_at !== undefined &&
    !conversation.persistent
  ) {
    await cancelFencedDeliveriesOnKill(ctx, conversation._id, now);
  } else {
    const rows = await pendingRowsByStatus(ctx, conversation._id);
    for (const row of rows) {
      if (row.execution_epoch !== binding.epoch) continue;
      if (row.delivery_status === "claimed" && row.active_delivery_attempt_id) {
        await requeueDeliveryBeforeEffect(
          ctx,
          head._id,
          row,
          row.active_delivery_attempt_id,
          {
            completed_at: now,
            failure_code: "EXECUTION_EPOCH_CHANGED",
          },
        );
      } else if (row.delivery_status !== "pending") continue;
      await ctx.db.patch(row._id, { execution_epoch: epoch });
    }
  }
  await seedEventRun(ctx, newBinding, conversation, epoch, now);
  await endExecutionRun(
    ctx,
    conversation._id,
    binding.epoch,
    "epoch-mint",
    now,
  );
  await setCurrentExecutionEpoch(ctx, head, epoch);
  await ctx.db.patch(head._id, {
    admission_epoch: epoch,
    pending_recovery_mint: undefined,
    ...(warn ? { orphan_warning_epoch: binding.epoch } : {}),
    updated_at: now,
  });
  return epoch;
}

export async function applyOwnedDisposalProof(
  ctx: DbCtx,
  conversation: Conversation,
  head: Head,
  binding: Binding,
  now: number,
) {
  if (!binding.required_capabilities.includes(STEER_BATON_CAPABILITY)) return;
  if (head.orphan_warning_epoch === binding.epoch)
    await ctx.db.patch(head._id, { orphan_warning_epoch: undefined });
  if (
    head.current_epoch !== binding.epoch ||
    head.device_move ||
    head.pending_epoch ||
    isConversationExecutionStopped(conversation) ||
    isConversationSafetyBlocked(conversation)
  )
    return;
  if (
    binding.state !== "stopped" &&
    binding.state !== "quarantined" &&
    binding.state !== "start-ambiguous" &&
    !(
      binding.state === "start-failed-before-effect" &&
      !binding.failure_retryable
    )
  )
    return;
  const pending =
    head.pending_recovery_mint ||
    (await ctx.db
      .query("pending_messages")
      .withIndex("by_conversation_epoch_delivery", (q: any) =>
        q
          .eq("conversation_id", conversation._id)
          .eq("execution_epoch", binding.epoch)
          .eq("delivery_status", "pending"),
      )
      .filter((q: any) => q.eq(q.field("status"), "pending"))
      .first());
  if (pending)
    await mintExecutionEpoch(ctx, conversation, head, binding, now, "recovery");
}

/**
 * Kill teardown for a FENCED conversation: cancel every delivery that has not
 * started, preserving the delivery-slot invariants.
 *
 * The legacy cancel path (pendingMessages.cancelQueuedMessagesOnKill) refuses
 * fenced rows on purpose — patching one to "cancelled" behind the epoch
 * machinery's back would strand its delivery_attempts row and the head's active
 * slot. So on a fenced conversation a kill used to cancel NOTHING, and the
 * queue simply outlived it. This is the sanctioned version of that cancel,
 * modeled on cancelUnstartedOldEpoch: a `pending` message is terminalized
 * outright; a `claimed` one also cancels its attempt and releases the head slot
 * it holds.
 *
 * A `delivery-started` or `ambiguous` message is LEFT ALONE and only counted:
 * its effect may already be in the pane, and only the delivery machinery may
 * resolve it. Unlike the epoch path this never throws — a kill must not be
 * abortable by whatever the delivery state happens to be.
 */
export async function cancelFencedDeliveriesOnKill(
  ctx: DbCtx,
  conversationId: Id<"conversations">,
  now: number = Date.now(),
  limit: number = 300,
  maxKillGeneration?: number,
): Promise<{ cancelled: number; inFlight: number; more: boolean }> {
  const head = await executionHead(ctx, conversationId);
  // Read the NON-TERMINAL queue through the status index, never the whole
  // by_conversation_id history: pending_messages is dominated by terminal
  // delivered rows, and collecting them all is what turns a kill on a busy
  // session into a transaction that throws (the documented anti-pattern behind
  // collectOldLegacyPendingMessages). Capped for the same reason — the caller
  // schedules a continuation for anything left over.
  const messages: any[] = [];
  let scanned = 0;
  for (const status of [
    "pending",
    "injected",
    "failed",
    "undeliverable",
    "held",
  ] as const) {
    if (scanned >= limit) break;
    const query = ctx.db.query("pending_messages");
    const rows = await (
      maxKillGeneration === undefined
        ? query.withIndex("by_conversation_status", (q: any) =>
            q.eq("conversation_id", conversationId).eq("status", status),
          )
        : query.withIndex("by_conversation_status_kill_generation", (q: any) =>
            q
              .eq("conversation_id", conversationId)
              .eq("status", status)
              .lte("kill_generation", maxKillGeneration),
          )
    ).take(limit - scanned);
    scanned += rows.length;
    for (const row of rows) {
      if (row.delivery_protocol_version !== undefined) messages.push(row);
    }
  }
  let cancelled = 0;
  let inFlight = 0;
  let releasedHeadSlot = false;
  for (const message of messages) {
    if (isTerminalDeliveryState(message.delivery_status)) continue;
    if (
      message.delivery_status === "delivery-started" ||
      message.delivery_status === "ambiguous"
    ) {
      inFlight += 1;
      continue;
    }
    if (message.delivery_status === "claimed") {
      const attempt = message.active_delivery_attempt_id
        ? await ctx.db.get(message.active_delivery_attempt_id)
        : null;
      // A claimed message whose attempt disagrees is not ours to unwind.
      if (!attempt || attempt.state !== "claimed") {
        inFlight += 1;
        continue;
      }
      await ctx.db.patch(attempt._id, {
        state: "cancelled-by-supersession" as const,
        completed_at: now,
      });
      if (
        head &&
        String(head.active_delivery_attempt_id) === String(attempt._id)
      ) {
        releasedHeadSlot = true;
      }
    } else if (message.delivery_status !== "pending") {
      inFlight += 1;
      continue;
    }
    await ctx.db.patch(message._id, {
      delivery_status: "cancelled-by-supersession" as const,
      active_delivery_attempt_id: undefined,
      status: "cancelled" as const,
    });
    cancelled += 1;
  }
  if (releasedHeadSlot && head) {
    await ctx.db.patch(head._id, {
      active_delivery_attempt_id: undefined,
      active_delivery_state: undefined,
      updated_at: now,
    });
  }
  if (head && cancelled) await advanceNonterminalHead(ctx, head, now);
  return { cancelled, inFlight, more: scanned >= limit };
}

export async function disposePreReadyBindingInDb(
  ctx: DbCtx,
  userId: Id<"users">,
  args: MoveBindingCredential & {
    conversationId: Id<"conversations">;
    epoch: number;
    expectedState:
      | "requested"
      | "starting"
      | "start-failed-before-effect"
      | "start-ambiguous";
    configurationRevision: number;
    ownerDeviceId: string;
    daemonBootId: string;
    operationId?: string;
    inspection: "proven-no-effect" | "runtime-quarantined" | "unknown";
    suspectedRuntimeId?: string;
    evidence: string;
    now: number;
  },
): Promise<
  { state: "stopped" | "quarantined" | "start-ambiguous" } | { accepted: false }
> {
  requireNonEmpty(args.evidence, "evidence");
  const head = await executionHead(ctx, args.conversationId);
  const move =
    head && (await authorizeMoveBinding(ctx, head, userId, args, false));
  const current = await ctx.db.get(args.conversationId);
  if (!current) return { accepted: false };
  const conversation =
    move?.conversation ??
    (await requireOwnedConversation(ctx, args.conversationId, userId));
  const binding =
    move?.binding ??
    (await executionBinding(ctx, args.conversationId, args.epoch));
  if (!head || !binding)
    fail("EXECUTION_EPOCH_FENCE_MISMATCH", "binding no longer exists");
  if (
    binding.configuration_revision !== args.configurationRevision ||
    binding.owner_device_id !== args.ownerDeviceId ||
    binding.daemon_boot_id !== args.daemonBootId
  ) {
    fail("EXECUTION_BINDING_FENCE_MISMATCH", "pre-ready binding fence changed");
  }
  const operationMatches =
    (binding.operation_id ?? undefined) === args.operationId;
  if (
    operationMatches &&
    binding.disposition_evidence === args.evidence &&
    args.inspection === "proven-no-effect" &&
    binding.state === "stopped" &&
    binding.pre_ready_disposition === "no-runtime-proven"
  ) {
    return { state: "stopped" };
  }
  if (
    operationMatches &&
    binding.disposition_evidence === args.evidence &&
    args.inspection === "runtime-quarantined" &&
    binding.state === "quarantined" &&
    binding.pre_ready_disposition === "runtime-quarantined" &&
    binding.suspected_runtime_id === args.suspectedRuntimeId
  ) {
    return { state: "quarantined" };
  }
  if (
    operationMatches &&
    binding.disposition_evidence === args.evidence &&
    args.inspection === "unknown" &&
    binding.state === "start-ambiguous" &&
    binding.suspected_runtime_id === args.suspectedRuntimeId
  ) {
    return { state: "start-ambiguous" };
  }
  if (
    head.current_epoch !== args.epoch &&
    head.pending_epoch !== args.epoch &&
    head.orphan_warning_epoch !== args.epoch
  )
    fail(
      "EXECUTION_EPOCH_FENCE_MISMATCH",
      "epoch is no longer current, pending, or warned",
    );
  if (binding.state !== args.expectedState) {
    fail("EXECUTION_BINDING_FENCE_MISMATCH", "pre-ready binding state changed");
  }
  if (binding.state === "requested") {
    if (args.operationId !== undefined || binding.operation_id !== undefined) {
      fail(
        "EXECUTION_OPERATION_FENCE_MISMATCH",
        "requested binding must not have a start operation",
      );
    }
    if (args.inspection !== "proven-no-effect") {
      fail(
        "PRE_READY_INSPECTION_REQUIRED",
        "an unclaimed request has no runtime to quarantine",
      );
    }
  } else {
    requireNonEmpty(args.operationId ?? "", "operationId");
    if (binding.operation_id !== args.operationId) {
      fail("EXECUTION_OPERATION_FENCE_MISMATCH", "startup operation changed");
    }
  }

  if (args.inspection === "unknown") {
    // A claimed startup can cross the external-create boundary. Uncertainty is
    // durable ambiguity, never a synonym for missing/no-effect.
    if (binding.state === "requested") {
      fail(
        "PRE_READY_INSPECTION_REQUIRED",
        "requested state is already proof no start was claimed",
      );
    }
    await ctx.db.patch(binding._id, {
      state: "start-ambiguous" as const,
      failure_code: "START_INSPECTION_UNKNOWN",
      failure_message:
        "runtime inspection could not prove absence or quarantine",
      suspected_runtime_id: args.suspectedRuntimeId,
      disposition_evidence: args.evidence,
      updated_at: args.now,
    });
    return { state: "start-ambiguous" };
  }

  if (args.inspection === "runtime-quarantined") {
    requireNonEmpty(args.suspectedRuntimeId ?? "", "suspectedRuntimeId");
    await ctx.db.patch(binding._id, {
      state: "quarantined" as const,
      pre_ready_disposition: "runtime-quarantined" as const,
      suspected_runtime_id: args.suspectedRuntimeId,
      disposition_evidence: args.evidence,
      stopped_reason: "pre-ready runtime quarantined",
      updated_at: args.now,
    });
    await applyOwnedDisposalProof(
      ctx,
      conversation,
      head,
      { ...binding, state: "quarantined" },
      args.now,
    );
    return { state: "quarantined" };
  }

  await ctx.db.patch(binding._id, {
    state: "stopped" as const,
    pre_ready_disposition: "no-runtime-proven" as const,
    disposition_evidence: args.evidence,
    stopped_reason: "inspection proved startup had no external effect",
    updated_at: args.now,
  });
  await applyOwnedDisposalProof(
    ctx,
    conversation,
    head,
    { ...binding, state: "stopped" },
    args.now,
  );
  return { state: "stopped" };
}
