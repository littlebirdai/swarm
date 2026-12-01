import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { settleCard } from "./approval-card.state";
import { admitLiveOnDevice } from "./session-admission.state";
import { transitionPromptAnswer } from "./edge/prompt-answer.state";

type Writer = Pick<MutationCtx, "db">;

export function fencedApprovalRunId(epoch: number) {
  return `fenced:${epoch}`;
}

export function approvalRun(
  ctx: Pick<QueryCtx, "db">,
  conversationId: Id<"conversations">,
  runId: string,
) {
  return ctx.db
    .query("approval_runs")
    .withIndex("by_run", (q) =>
      q.eq("run_id", runId).eq("conversation_id", conversationId),
    )
    .unique();
}

type LaunchRun = Pick<
  Doc<"approval_runs">,
  | "run_id"
  | "conversation_id"
  | "owner_user_id"
  | "owner_device_id"
  | "team_id"
  | "agent"
  | "channel"
  | "launch"
>;

type RunTransition =
  | { kind: "start"; launch: LaunchRun }
  | { kind: "end"; run: Doc<"approval_runs">; reason: string; now: number };

async function transitionApprovalRun(ctx: Writer, transition: RunTransition) {
  if (transition.kind === "end") {
    const { run, reason, now } = transition;
    if (run.status !== "live") return;
    await ctx.db.patch(run._id, {
      status: "ended",
      ended_at: now,
      ended_reason: reason,
    });
    return run._id;
  }
  const launch = transition.launch;
  const existing = await approvalRun(
    ctx,
    launch.conversation_id,
    launch.run_id,
  );
  const live = { ...launch, status: "live" as const };
  const started_at =
    existing?.status === "live" ? existing.started_at : Date.now();
  if (!existing) return ctx.db.insert("approval_runs", { ...live, started_at });
  await ctx.db.patch(existing._id, {
    ...live,
    started_at,
    ended_at: undefined,
    ended_reason: undefined,
  });
  return existing._id;
}

export async function startUnfencedApprovalRun(
  ctx: Writer,
  launch: Omit<LaunchRun, "run_id">,
) {
  await endApprovalRun(ctx, launch.conversation_id, "run_replaced");
  const runId = crypto.randomUUID();
  await transitionApprovalRun(ctx, {
    kind: "start",
    launch: { ...launch, run_id: runId },
  });
  return runId;
}

export async function startApprovalRun(
  ctx: Writer,
  binding: Doc<"execution_bindings">,
) {
  if (binding.state !== "ready") return;
  const conversation = await ctx.db.get(binding.conversation_id);
  if (
    !conversation ||
    conversation.execution_stopped === true ||
    conversation.inbox_killed_at !== undefined ||
    conversation.inbox_closed_at !== undefined ||
    conversation.user_id !== binding.owner_user_id ||
    conversation.owner_device_id !== binding.owner_device_id
  )
    return;
  return transitionApprovalRun(ctx, {
    kind: "start",
    launch: {
      conversation_id: conversation._id,
      run_id: fencedApprovalRunId(binding.epoch),
      owner_user_id: binding.owner_user_id,
      owner_device_id: binding.owner_device_id,
      team_id: conversation.team_id ?? null,
      agent: binding.actual_agent ?? binding.requested_agent,
      channel: binding.launch?.rule === "l4" ? "none" : "structured",
      launch: binding.launch ?? {},
    },
  });
}

export async function endApprovalRun(
  ctx: Writer,
  conversationId: Id<"conversations">,
  reason: string,
  { runId }: { runId?: string } = {},
) {
  const runs = await ctx.db
    .query("approval_runs")
    .withIndex("by_conversation_status", (q) =>
      q.eq("conversation_id", conversationId).eq("status", "live"),
    )
    .collect();
  const matches = runs.filter(
    (run) => runId === undefined || run.run_id === runId,
  );
  const now = Date.now();
  for (const run of matches) {
    await transitionApprovalRun(ctx, { kind: "end", run, reason, now });
  }

  const cards = await ctx.db
    .query("pending_permissions")
    .withIndex("by_conversation_status", (q) =>
      q.eq("conversation_id", conversationId).eq("status", "pending"),
    )
    .collect();
  for (const card of cards) {
    if (runId !== undefined && card.run_id !== runId) continue;
    await settleCard(
      ctx,
      card,
      {
        status: "session_ended",
        answer: { type: "cancel" },
        settled_by: { kind: "system", reason: "session_ended" },
      },
      now,
    );
  }

  const answers = await ctx.db
    .query("edge_prompt_answers")
    .withIndex("by_conversation_prompt", (q) =>
      q.eq("conversation_id", conversationId),
    )
    .filter((q) => q.eq(q.field("finished_at"), undefined))
    .collect();
  for (const answer of answers) {
    if (runId !== undefined && fencedApprovalRunId(answer.run) !== runId)
      continue;
    await transitionPromptAnswer(ctx, { kind: "finish", answer, now });
  }
}

export async function approvalRunLease(
  ctx: { db: QueryCtx["db"] },
  run: Doc<"approval_runs">,
  now = Date.now(),
) {
  const head = await ctx.db
    .query("conversation_execution_heads")
    .withIndex("by_conversation", (q) =>
      q.eq("conversation_id", run.conversation_id),
    )
    .unique();
  if (
    head?.current_epoch === undefined ||
    head.device_move ||
    head.protocol_state !== "fenced" ||
    fencedApprovalRunId(head.current_epoch) !== run.run_id
  )
    return null;
  const binding = await ctx.db
    .query("execution_bindings")
    .withIndex("by_conversation_epoch", (q) =>
      q
        .eq("conversation_id", run.conversation_id)
        .eq("epoch", head.current_epoch!),
    )
    .unique();
  if (
    binding?.state !== "ready" ||
    binding.owner_device_id !== run.owner_device_id ||
    binding.owner_user_id !== run.owner_user_id
  )
    return null;
  if (binding.transport === "tmux" && !binding.requires_run_lease)
    return { binding, lease: null };
  if (!binding.claim_id || !binding.daemon_boot_id) return null;
  const [lease, boot] = await Promise.all([
    ctx.db
      .query("run_leases")
      .withIndex("by_conversation_claim", (q) =>
        q
          .eq("conversation_id", run.conversation_id)
          .eq("claim_id", binding.claim_id!),
      )
      .unique(),
    ctx.db
      .query("execution_daemon_boots")
      .withIndex("by_user_device", (q) =>
        q
          .eq("user_id", run.owner_user_id)
          .eq("owner_device_id", run.owner_device_id),
      )
      .unique(),
  ]);
  if (
    !lease ||
    lease.binding_id !== binding._id ||
    lease.boot !== binding.daemon_boot_id ||
    (boot && boot.daemon_boot_id !== lease.boot) ||
    lease.released_at !== undefined ||
    lease.expires_at <= now
  )
    return null;
  return { binding, lease };
}

type ApprovalConversationFields = Pick<
  Doc<"conversations">,
  | "unattended"
  | "tool_fence"
  | "user_id"
  | "agent_type"
  | "session_id"
  | "project_path"
  | "is_private"
  | "team_id"
  | "auto_shared"
  | "parent_conversation_id"
>;

export async function admitApprovalRunConversation(
  ctx: Writer,
  current: Doc<"conversations"> | null,
  { device, ...fields }: ApprovalConversationFields & { device: string },
) {
  if (current) {
    await admitLiveOnDevice(ctx, current, {
      kind: "report",
      target: device,
      patch: { unattended: fields.unattended, tool_fence: fields.tool_fence },
    });
    return current._id;
  }
  const now = Date.now();
  const { conversationId } = await admitLiveOnDevice(ctx, null, {
    kind: fields.parent_conversation_id ? "spawn" : "report",
    target: device,
    fields: {
      ...fields,
      started_at: now,
      updated_at: now,
      message_count: 0,
      status: "active",
    },
  });
  await ctx.db.patch(conversationId, { short_id: conversationId.slice(0, 7) });
  return conversationId;
}
