import { bindingHasBatonCapability } from "./baton-capabilities.rules";
import {
  EDGE_PROTOCOL_VERSION as v1,
  STEER_BATON_CAPABILITY,
  parseCommandsNextResponse,
  type CommandsNextResponse,
  type CommandsResultResponse,
} from "@codecast/edge-contract";
import { TURN_STARTER_PROJECTION_VERSION } from "@codecast/session-contract/turn-projection";
import { verifyDeviceApiToken } from "@platform/auth/convex";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { approvalCardPromptDigest } from "../approval-card-digest.rules";
import { currentPromptBinding } from "./prompt-authority.rules";
import { isFreshTurnProjection, ownedRun } from "./runLease";

type PromptPosition = {
  conversation_id: Id<"conversations">;
  run: number;
  lease_id: Id<"run_leases">;
  turn_id: string;
  prompt_id: string;
};

type Reader = Pick<QueryCtx, "db">;
type Device = { bearer: string; machine: string; boot: string };
type Next = Extract<CommandsNextResponse, { status: "empty" | "command" }>;
type Result = Extract<
  CommandsResultResponse,
  { status: "recorded" | "duplicate" | "stale" }
>;

type PromptTarget = Omit<PromptPosition, "lease_id">;

async function readBoundPromptTurn(
  ctx: Reader,
  conversation: Doc<"conversations">,
  expected?: { run: number; lease_id?: Id<"run_leases"> },
) {
  const current = await currentPromptBinding(ctx, conversation, expected?.run);
  if (!current) return null;
  const { head, binding, claimId } = current;
  const { conversation_id, epoch: run } = binding;
  const [lease, projection] = await Promise.all([
    expected?.lease_id
      ? ctx.db.get(expected.lease_id)
      : ctx.db
          .query("run_leases")
          .withIndex("by_conversation_claim", (q) =>
            q.eq("conversation_id", conversation_id).eq("claim_id", claimId),
          )
          .unique(),
    ctx.db
      .query("run_turn_projections")
      .withIndex("by_conversation_run", (q) =>
        q.eq("conversation_id", conversation_id).eq("run", run),
      )
      .unique(),
  ]);
  const now = Date.now();
  return { head, binding, claimId, lease, projection, now };
}

async function openPromptTurn(
  ctx: Reader,
  conversation: Doc<"conversations">,
  expected?: { run: number; lease_id?: Id<"run_leases"> },
) {
  const bound = await readBoundPromptTurn(ctx, conversation, expected);
  if (!bound) return null;
  const { head, binding, lease, projection, now } = bound;
  const { epoch: run } = binding;
  if (
    !lease ||
    !isFreshTurnProjection(binding, lease, projection, now) ||
    !projection?.open_turn
  )
    return null;
  return {
    conversation,
    binding,
    lease,
    lease_remaining_ms: lease.expires_at - now,
    projectionVersion: projection.projection_version,
    turn: projection.open_turn,
    admitting:
      head.admission_epoch === undefined || head.admission_epoch === run,
  };
}

async function openPrompt(
  ctx: Reader,
  position: PromptTarget & { lease_id?: Id<"run_leases"> },
  owner?: Id<"users">,
) {
  const conversation = await ctx.db.get(position.conversation_id);
  if (!conversation || (owner !== undefined && conversation.user_id !== owner))
    return null;
  const opened = await openPromptTurn(ctx, conversation, position);
  return opened?.turn.id === position.turn_id &&
    opened.turn.prompt_ids.includes(position.prompt_id)
    ? opened
    : null;
}

export async function observedFencedTurn(
  ctx: Reader,
  conversationId: Id<"conversations">,
  actor: Id<"users"> | null,
) {
  if (!actor) return null;
  const conversation = await ctx.db.get(conversationId);
  if (
    conversation?.user_id !== actor ||
    conversation.execution_protocol_state !== "fenced"
  )
    return null;
  const opened = await openPromptTurn(ctx, conversation);
  if (
    !opened ||
    !opened.admitting ||
    opened.projectionVersion !== TURN_STARTER_PROJECTION_VERSION ||
    !bindingHasBatonCapability(opened.binding, STEER_BATON_CAPABILITY) ||
    !opened.turn.starter ||
    opened.turn.start_event_seq === undefined
  )
    return null;
  return {
    _id: conversationId,
    observed_turn: {
      id: opened.turn.id,
      run: opened.binding.epoch,
      start_event_seq: opened.turn.start_event_seq,
    },
    lease_remaining_ms: opened.lease_remaining_ms,
  };
}

function command(
  id: string,
  position: PromptPosition,
  actor: string,
  answer: Doc<"edge_prompt_answers">["answer"],
  lease: Doc<"run_leases">,
) {
  return parseCommandsNextResponse({
    v: v1,
    status: "command",
    command_id: id,
    name: "prompt_answer",
    claim: {
      session: String(position.conversation_id),
      run: position.run,
      fencing_token: lease.fencing_token,
    },
    expected: {
      kind: "prompt",
      run: position.run,
      prompt_id: position.prompt_id,
    },
    args: {
      by: { kind: actor.startsWith("system:") ? "agent" : "person", id: actor },
      answer,
    },
  });
}

async function answersOpenPromptDigest(
  ctx: Reader,
  row: Doc<"edge_prompt_answers">,
) {
  const card = await ctx.db
    .query("pending_permissions")
    .withIndex("by_conversation_request_key", (q) =>
      q
        .eq("conversation_id", row.conversation_id)
        .eq("request_key", row.request_key),
    )
    .unique();
  return (
    card?.fenced_prompt_id === row.prompt_id &&
    card.fenced_prompt_turn_id === row.turn_id &&
    approvalCardPromptDigest(card) === row.prompt_digest
  );
}

export async function nextPromptAnswer(
  ctx: MutationCtx,
  args: Device,
): Promise<Next> {
  const empty = { v: v1, status: "empty" } as const;
  const auth = await verifyDeviceApiToken(ctx, args.bearer);
  if (!auth || auth.deviceId !== args.machine) return empty;
  const rows = await ctx.db
    .query("edge_prompt_answers")
    .withIndex("by_device_boot_pending", (q) =>
      q
        .eq("owner_user_id", auth.userId)
        .eq("device_id", args.machine)
        .eq("boot", args.boot)
        .eq("finished_at", undefined),
    )
    .take(32);
  for (const row of rows) {
    const opened = await openPrompt(ctx, row, auth.userId);
    if (
      opened?.binding.daemon_boot_id === args.boot &&
      opened.binding.owner_device_id === args.machine &&
      (await answersOpenPromptDigest(ctx, row))
    ) {
      const parsed = command(
        row._id,
        row,
        row.actor_user_id,
        row.answer,
        opened.lease,
      );
      if (parsed.ok && parsed.value.status === "command") return parsed.value;
    }
    if (!opened) {
      const conversation = await ctx.db.get(row.conversation_id);
      const bound =
        conversation && (await readBoundPromptTurn(ctx, conversation, row));
      if (
        bound?.lease &&
        bound.binding.owner_device_id === args.machine &&
        bound.binding.daemon_boot_id === args.boot &&
        bound.lease.claim_id === bound.claimId &&
        isFreshTurnProjection(
          bound.binding,
          bound.lease,
          bound.projection,
          bound.now,
        ) &&
        bound.projection?.open_turn?.id === row.turn_id &&
        !bound.projection.open_turn.prompt_ids.includes(row.prompt_id)
      )
        continue;
    }
    await transitionPromptAnswer(ctx, {
      kind: "finish",
      answer: row,
      now: Date.now(),
    });
  }
  return empty;
}

export async function finishPromptAnswer(
  ctx: MutationCtx,
  args: Device & {
    command_id: string;
    claim?: { session: string; run: number; fencing_token: string };
  },
): Promise<Result> {
  const stale = { v: v1, status: "stale" } as const;
  if (!args.claim) return stale;
  const id = ctx.db.normalizeId("edge_prompt_answers", args.command_id);
  const row = id && (await ctx.db.get(id));
  if (
    !row ||
    row.device_id !== args.machine ||
    row.boot !== args.boot ||
    String(row.conversation_id) !== args.claim.session ||
    row.run !== args.claim.run
  )
    return stale;
  const run = await ownedRun(ctx, {
    bearer: args.bearer,
    conversation_id: args.claim.session,
  });
  if (!run) {
    const auth = await verifyDeviceApiToken(ctx, args.bearer);
    if (auth?.userId !== row.owner_user_id || auth.deviceId !== row.device_id)
      return stale;
    const conversation = await ctx.db.get(row.conversation_id);
    if (
      !conversation ||
      isConversationExecutionStopped(conversation) ||
      (await executionHead(ctx, row.conversation_id))?.device_move
    )
      await transitionPromptAnswer(ctx, {
        kind: "finish",
        answer: row,
        now: Date.now(),
      });
    return stale;
  }
  const lease = await ctx.db.get(row.lease_id);
  if (
    run.binding.owner_user_id !== row.owner_user_id ||
    run.binding.owner_device_id !== args.machine ||
    run.binding.daemon_boot_id !== args.boot ||
    run.binding.epoch !== row.run ||
    !lease ||
    lease.binding_id !== run.binding._id ||
    lease.claim_id !== run.binding.claim_id ||
    lease.boot !== args.boot ||
    lease.released_at !== undefined ||
    lease.expires_at <= Date.now() ||
    lease.fencing_token !== args.claim.fencing_token
  )
    return stale;
  const finished = await transitionPromptAnswer(ctx, {
    kind: "finish",
    answer: row,
    now: Date.now(),
  });
  return { v: v1, status: finished ? "recorded" : "duplicate" };
}
import { executionHead } from "../execution-binding.state";
import { isConversationExecutionStopped } from "../sessionStarts";
import { transitionPromptAnswer } from "./prompt-answer.state";
