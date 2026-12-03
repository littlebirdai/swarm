import { isCounted } from "./session-nesting.rules";
import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import { ownedAgentsOf, registeredDaemonBoot } from "./execution-daemon.state";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { isConversationSafetyBlocked } from "../conversationSafety";
import {
  bindingEvidenceWire,
  executionBinding,
  executionRequestWire,
  nextExecutionEpoch,
  watchesOwnedInbox,
} from "./execution-binding.state";
import {
  capabilitiesEqual,
  fail,
  requireNonEmpty,
  requireProtocolCapabilities,
  requireProtocolVersion,
  wireDefinitionPolicy,
  wireIsolation,
} from "./execution-binding.validators";
import { sessionStartOf } from "./sessionStarts";

function sourceMoveFor(
  head: Doc<"conversation_execution_heads">,
  bindings: {
    state: string;
    daemonBootMatch: boolean;
    request: {
      target: { epoch: number };
      requiredCapabilities: readonly string[];
    };
  }[],
  reconciledBoot: boolean,
) {
  const move = head.device_move;
  if (
    head.active_delivery_attempt_id !== undefined ||
    !move?.move_id ||
    move.forced ||
    move.driver ||
    move.phase !== undefined ||
    move.source_stopped_at !== undefined ||
    move.source_replacement_boot_id !== undefined ||
    move.source_epoch !== head.current_epoch
  )
    return undefined;
  const current = bindings.find(
    ({ request }) => request.target.epoch === move.source_epoch,
  );
  if (
    current?.state !== "ready" ||
    (!current.daemonBootMatch &&
      !(
        reconciledBoot &&
        current.request.requiredCapabilities.includes(STEER_BATON_CAPABILITY)
      ))
  )
    return undefined;
  return { moveId: move.move_id, epoch: move.source_epoch };
}

export async function executionWorkFor(
  ctx: QueryCtx,
  userId: Id<"users">,
  device: string,
  boundToDevice: boolean,
  args: {
    daemon_boot_id: string;
    protocol_version: number;
    capabilities: Doc<"execution_bindings">["required_capabilities"];
  },
) {
  requireNonEmpty(device, "ownerDeviceId");
  requireNonEmpty(args.daemon_boot_id, "daemonBootId");
  requireProtocolVersion(args.protocol_version);
  requireProtocolCapabilities(args.capabilities);
  const baseCapabilities = args.capabilities.filter(
    (capability) => capability !== STEER_BATON_CAPABILITY,
  );
  const boot = boundToDevice
    ? await registeredDaemonBoot(ctx, userId, device)
    : null;
  const currentBoot = boot?.daemon_boot_id === args.daemon_boot_id;
  const ownedAgents: readonly string[] = currentBoot ? ownedAgentsOf(boot) : [];
  const pendingPromptAnswers = currentBoot
    ? await ctx.db
        .query("edge_prompt_answers")
        .withIndex("by_device_boot_pending", (q) =>
          q
            .eq("owner_user_id", userId)
            .eq("device_id", device)
            .eq("boot", args.daemon_boot_id)
            .eq("finished_at", undefined),
        )
        .take(32)
    : [];
  const pendingPromptAnswerByConversation = new Map<string, string>();
  for (const row of pendingPromptAnswers) {
    const id = String(row.conversation_id);
    if (!pendingPromptAnswerByConversation.has(id))
      pendingPromptAnswerByConversation.set(id, String(row._id));
  }
  const heads = await ctx.db
    .query("conversation_execution_heads")
    .withIndex("by_owner_state_idle", (q) =>
      q
        .eq("owner_user_id", userId)
        .eq("protocol_state", "fenced")
        .eq("execution_idle", undefined),
    )
    .collect();
  const destinationHeads = boundToDevice
    ? (
        await Promise.all(
          (["retarget", "activate"] as const).map((step) =>
            ctx.db
              .query("conversation_execution_heads")
              .withIndex("by_move_destination", (q) =>
                q
                  .eq("device_move.destination_runner_id", userId)
                  .eq("device_move.destination_device_id", device)
                  .eq("device_move.phase", "preparing")
                  .eq("device_move.driver.step", step),
              )
              .take(32),
          ),
        )
      ).flat()
    : [];
  const moving = new Set(destinationHeads.map((head) => head._id));
  const workFor = async (head: Doc<"conversation_execution_heads">) => {
    const conversationId = head.conversation_id;
    const card = await sessionStartOf(ctx.db, conversationId);
    if (
      !card ||
      card.execution_stopped ||
      card.execution_safety_blocked ||
      card.execution_held
    )
      return undefined;
    let conversationRead: Promise<Doc<"conversations"> | null> | undefined;
    const conversation = () =>
      (conversationRead ??= ctx.db.get(conversationId));
    if (card.execution_safety_blocked === undefined) {
      const row = await conversation();
      if (!row || isConversationSafetyBlocked(row)) return undefined;
    }
    if (head.protocol_version !== args.protocol_version) {
      fail(
        "EXECUTION_PROTOCOL_VERSION_MISMATCH",
        "stored head differs from daemon handshake",
      );
    }
    const move = moving.has(head._id) ? head.device_move : undefined;
    const epochs = move
      ? [move.next_epoch]
      : [
          ...new Set(
            [
              head.current_epoch,
              head.pending_epoch,
              head.orphan_warning_epoch,
            ].filter(Number.isSafeInteger),
          ),
        ];
    const bindings = [];
    const epochBindings = await Promise.all(
      epochs.map((epoch) =>
        executionBinding(ctx, head.conversation_id, epoch as number),
      ),
    );
    for (const binding of epochBindings) {
      if (!binding || binding.owner_device_id !== device) continue;
      if (
        move &&
        (binding.move_id !== move.move_id ||
          binding.owner_user_id !== userId ||
          binding.daemon_boot_id !== args.daemon_boot_id)
      )
        continue;
      if (
        binding.required_capabilities.includes(STEER_BATON_CAPABILITY) &&
        !(
          currentBoot &&
          binding.state === "ready" &&
          binding.daemon_boot_id === args.daemon_boot_id
        ) &&
        !ownedAgents.includes(binding.requested_agent)
      )
        continue;
      if (
        !capabilitiesEqual(
          binding.required_capabilities.filter(
            (capability: string) => capability !== STEER_BATON_CAPABILITY,
          ),
          baseCapabilities,
        )
      ) {
        fail(
          "EXECUTION_CAPABILITY_MISMATCH",
          "stored binding differs from daemon handshake",
        );
      }
      const hasRuntimeEvidence =
        binding.state === "ready" ||
        binding.state === "stopped" ||
        binding.state === "quarantined";
      const needsProof =
        binding.required_capabilities.includes(STEER_BATON_CAPABILITY) &&
        currentBoot &&
        binding.daemon_boot_id === args.daemon_boot_id &&
        (binding.epoch === head.orphan_warning_epoch ||
          (binding.epoch === head.current_epoch &&
            (head.pending_recovery_mint ||
              (await ctx.db
                .query("pending_messages")
                .withIndex("by_conversation_epoch_delivery", (q) =>
                  q
                    .eq("conversation_id", conversationId)
                    .eq("execution_epoch", binding.epoch)
                    .eq("delivery_status", "pending"),
                )
                .filter((q) => q.eq(q.field("status"), "pending"))
                .first()) !== null))) &&
        (binding.state === "start-ambiguous" ||
          (binding.state === "quarantined" &&
            !binding.pre_ready_disposition &&
            binding.quarantine_stopped_at === undefined));
      if (binding.epoch === head.orphan_warning_epoch && !needsProof) continue;
      bindings.push({
        state: binding.state,
        daemonBootMatch: binding.daemon_boot_id === args.daemon_boot_id,
        request: executionRequestWire(binding),
        ...(needsProof
          ? {
              disposal: "needs-proof" as const,
              operationId: binding.operation_id,
              suspectedRuntimeId:
                binding.suspected_runtime_id ?? binding.runtime_id,
            }
          : {}),
        ...(hasRuntimeEvidence && !binding.pre_ready_disposition
          ? { binding: bindingEvidenceWire(binding) }
          : {}),
      });
    }
    const intent =
      !move &&
      head.successor_intent?.status === "pending" &&
      head.successor_intent.expected_current_epoch === head.current_epoch &&
      isCounted(await conversation())
        ? head.successor_intent
        : undefined;
    const pendingIntent =
      intent?.status === "pending" &&
      intent.owner_device_id === device &&
      (ownedAgents.includes(intent.requested_agent) ||
        !intent.required_capabilities.includes(STEER_BATON_CAPABILITY))
        ? {
            intentId: intent.intent_id,
            expectedCurrentEpoch: intent.expected_current_epoch,
            policy: intent.policy,
            request: {
              target: {
                conversationId: String(head.conversation_id),
                epoch: await nextExecutionEpoch(ctx, head.conversation_id),
                requestedAgent: intent.requested_agent,
                transport: intent.transport,
                projectPath: intent.project_path,
                isolation: wireIsolation(intent.isolation),
              },
              configuration: {
                revision: intent.configuration_revision,
                model: intent.model,
                effort: intent.effort,
                definition: wireDefinitionPolicy(intent.definition_policy),
              },
              ownerDeviceId: intent.owner_device_id,
              daemonBootId: args.daemon_boot_id,
              requiredCapabilities: intent.required_capabilities,
              protocolVersion: intent.protocol_version,
              trigger: "recovery" as const,
            },
          }
        : undefined;
    const moveSource =
      move || !boundToDevice
        ? undefined
        : sourceMoveFor(
            head,
            bindings,
            currentBoot && boot?.reconciled_at !== undefined,
          );
    const freshStart =
      head.current_epoch === 1 &&
      !pendingIntent &&
      !moveSource &&
      bindings.length > 0 &&
      bindings.every(
        (work) => work.state === "requested" && !("binding" in work),
      );
    const background =
      freshStart && (await conversation())?.start_priority === "background";
    if (bindings.length > 0 || pendingIntent) {
      const watchesInbox = watchesOwnedInbox(
        head,
        bindings,
        ownedAgents,
        currentBoot ? args.daemon_boot_id : undefined,
      );
      const turn =
        watchesInbox && head.current_epoch !== undefined
          ? await ctx.db
              .query("run_turn_projections")
              .withIndex("by_conversation_run", (q) =>
                q
                  .eq("conversation_id", head.conversation_id)
                  .eq("run", head.current_epoch!),
              )
              .unique()
          : null;
      return {
        conversationId: String(head.conversation_id),
        currentEpoch: head.current_epoch,
        pendingEpoch: head.pending_epoch,
        pendingPolicy: head.pending_policy,
        bindings,
        pendingIntent,
        ...(moveSource ? { moveSource } : {}),
        ...(watchesInbox
          ? { nextDeliverySequence: head.next_conversation_sequence }
          : {}),
        ...(turn ? { openTurn: turn.open_turn?.id ?? null } : {}),
        ...(watchesInbox && head.resume_generation !== undefined
          ? { resumeGeneration: head.resume_generation }
          : {}),
        ...(pendingPromptAnswerByConversation.has(String(head.conversation_id))
          ? {
              pendingPromptAnswerId: pendingPromptAnswerByConversation.get(
                String(head.conversation_id),
              ),
            }
          : {}),
        ...(watchesInbox && head.restart_generation !== undefined
          ? { restartGeneration: head.restart_generation }
          : {}),
        ...(background ? { startPriority: "background" as const } : {}),
      };
    }
    return undefined;
  };
  const work = (
    await Promise.all(
      [
        ...heads.filter((head) => !head.device_move?.driver),
        ...destinationHeads,
      ].map(workFor),
    )
  ).filter((item) => item !== undefined);
  const retirements = currentBoot
    ? await ctx.db
        .query("pending_worktree_retirements")
        .withIndex("by_owner_device_key", (q) =>
          q.eq("owner_user_id", userId).eq("owner_device_id", device),
        )
        .take(32)
    : [];
  return {
    work,
    pendingWorktreeRetirements: retirements.map((row) => ({
      id: String(row._id),
      conversationId: String(row.conversation_id),
      epoch: row.epoch,
      projectPath: row.project_path,
      worktreePath: row.worktree_path,
      worktreeName: row.worktree_name,
    })),
  };
}
