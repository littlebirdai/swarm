import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { requeueDeliveryBeforeEffect } from "./delivery-slot.state";
import { pendingByIntent } from "./execution-queue.reads";

type Db = Pick<MutationCtx, "db">;
type Turn = NonNullable<Doc<"run_turn_projections">["open_turn"]>;
type Baton = { run: number; holder: Id<"users">; token: number; now: number };

const starterSteerScan = 64;

function isImpliedStarterSteer(
  message: Doc<"pending_messages">,
  turn: Turn,
  { run, holder }: Baton,
) {
  const observed = message.delivery_observed_turn;
  return (
    message.delivery_intent === "steer" &&
    message.delivery_baton_token === null &&
    message.human === true &&
    message.origin === undefined &&
    message.from_conversation_id === undefined &&
    message.from_user_id === holder &&
    observed?.run === run &&
    observed.id === turn.id &&
    observed.start_event_seq === turn.start_event_seq
  );
}

async function claimedStarterSteer(
  ctx: Db,
  head: Doc<"conversation_execution_heads">,
  turn: Turn,
  baton: Baton,
) {
  if (
    head.active_delivery_attempt_id === undefined ||
    head.active_delivery_state !== "claimed"
  )
    return null;
  const attempt = await ctx.db.get(head.active_delivery_attempt_id);
  if (attempt?.state !== "claimed") return null;
  const message = await ctx.db.get(attempt.message_id);
  return message?.delivery_status === "claimed" &&
    isImpliedStarterSteer(message, turn, baton)
    ? { attempt, message }
    : null;
}

export async function convertTurnBaton(
  ctx: Db,
  head: Doc<"conversation_execution_heads">,
  projection: Doc<"run_turn_projections">,
  turn: Turn,
  baton: Baton,
) {
  if (turn.baton_converted) return;
  await ctx.db.patch(projection._id, {
    open_turn: { ...turn, baton_converted: true },
  });
  if (turn.starter?.kind !== "person" || turn.starter.id !== baton.holder)
    return;
  const pending = await pendingByIntent(
    ctx,
    head,
    baton.run,
    "steer",
    starterSteerScan,
  );
  for (const message of pending)
    if (
      message.active_delivery_attempt_id === undefined &&
      isImpliedStarterSteer(message, turn, baton)
    )
      await ctx.db.patch(message._id, { delivery_baton_token: baton.token });
  const claimed = await claimedStarterSteer(ctx, head, turn, baton);
  if (!claimed) return;
  await requeueDeliveryBeforeEffect(
    ctx,
    head._id,
    claimed.message,
    claimed.attempt._id,
    {
      failure_code: "BATON_CONVERTED",
      failure_message: "baton-converted",
      completed_at: baton.now,
    },
  );
  await ctx.db.patch(claimed.message._id, {
    delivery_baton_token: baton.token,
  });
}
