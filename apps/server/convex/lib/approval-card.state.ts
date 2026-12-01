import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";

import { approvalRun, approvalRunLease } from "./approval-run.state";
import { transitionPromptAnswer } from "./edge/prompt-answer.state";
import { approvalCardPromptDigest } from "./approval-card-digest.rules";

type Card = Doc<"pending_permissions">;
type Settlement = {
  status: Exclude<Card["status"], "pending">;
  answer: NonNullable<Card["answer"]>;
  settled_by: NonNullable<Card["settled_by"]>;
};
type Writer = Pick<MutationCtx, "db">;
type NewCard = Omit<
  Card,
  "_id" | "_creationTime" | "status" | "answer" | "settled_by" | "resolved_at"
>;
type Open = { kind: "open"; card: NewCard };
type Settle = {
  kind: "settle";
  card: Card;
  settlement: Settlement;
  now: number;
};

export function transitionApprovalCard(
  ctx: Writer,
  input: Open,
): Promise<Id<"pending_permissions">>;
export function transitionApprovalCard(
  ctx: Writer,
  input: Settle,
): Promise<boolean>;
export async function transitionApprovalCard(
  ctx: Writer,
  input: Open | Settle,
) {
  if (input.kind === "open")
    return ctx.db.insert("pending_permissions", {
      ...input.card,
      status: "pending",
    });
  const { card, settlement, now } = input;

  if (card.status !== "pending") return false;
  await ctx.db.patch(card._id, { ...settlement, resolved_at: now });
  const { answer, settled_by } = settlement;
  const promptId = card.fenced_prompt_id;
  const turnId = card.fenced_prompt_turn_id;
  const runId = card.run_id;
  if (
    promptId === undefined ||
    !turnId ||
    answer.type === "cancel" ||
    (settled_by.kind === "system" && settled_by.reason === "no_open_turn")
  )
    return true;
  const run = await approvalRun(ctx, card.conversation_id, runId);
  const current =
    run?.status === "live" ? await approvalRunLease(ctx, run, now) : null;
  if (!current?.lease || !current.binding.daemon_boot_id) return true;
  const { binding, lease } = current;
  await transitionPromptAnswer(ctx, {
    kind: "enqueue",
    answer: {
      conversation_id: card.conversation_id,
      owner_user_id: binding.owner_user_id,
      device_id: binding.owner_device_id,
      boot: binding.daemon_boot_id,
      run: binding.epoch,
      lease_id: lease._id,
      turn_id: turnId,
      prompt_id: promptId,
      request_key: card.request_key,
      prompt_digest: approvalCardPromptDigest(card),
      actor_user_id:
        settled_by.kind === "person"
          ? settled_by.id
          : `system:${settled_by.reason}`,
      answer,
    },
  });
  return true;
}

export function settleCard(
  ctx: Writer,
  card: Card,
  settlement: Settlement,
  now = Date.now(),
) {
  return transitionApprovalCard(ctx, { kind: "settle", card, settlement, now });
}
