import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import type { Doc } from "../_generated/dataModel";
import { loadRunLeaseClaim, remainingLease } from "./edge/runLease";
import {
  executionBinding,
  executionHead,
  type DbCtx,
} from "./execution-binding.state";
import { isConversationExecutionStopped } from "./sessionStarts";

export async function currentOwnedBinding(
  ctx: DbCtx,
  conversation: Pick<Doc<"conversations">, "_id" | "execution_protocol_state">,
) {
  if (conversation.execution_protocol_state !== "fenced") return null;
  const head = await executionHead(ctx, conversation._id);
  if (head?.current_epoch === undefined) return null;
  const binding = await executionBinding(
    ctx,
    conversation._id,
    head.current_epoch,
  );
  return binding?.required_capabilities.includes(STEER_BATON_CAPABILITY)
    ? { head, binding }
    : null;
}

export async function ownedLiveTurn(
  ctx: DbCtx,
  conversation: Doc<"conversations">,
  now: number,
) {
  const owned = await currentOwnedBinding(ctx, conversation);
  if (!owned) return null;
  const { head, binding } = owned;
  const run: number = binding.epoch;
  const idle = { run, fencingToken: null, turn: null, deliveryInFlight: false };
  if (
    isConversationExecutionStopped(conversation) ||
    head.device_move ||
    binding.state !== "ready" ||
    !binding.claim_id
  )
    return idle;
  const lease = await loadRunLeaseClaim(
    ctx,
    conversation._id,
    binding.claim_id,
  );
  if (!lease || remainingLease(binding, lease, now) <= 0) return idle;
  const projection: Doc<"run_turn_projections"> | null = await ctx.db
    .query("run_turn_projections")
    .withIndex("by_conversation_run", (q: any) =>
      q.eq("conversation_id", conversation._id).eq("run", run),
    )
    .unique();
  return {
    run,
    fencingToken: lease.fencing_token,
    turn: projection?.open_turn ?? null,
    deliveryInFlight: head.active_delivery_attempt_id !== undefined,
  };
}
