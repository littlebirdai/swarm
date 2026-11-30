import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { requeueDeliveryBeforeEffect } from "./delivery-slot.state";
import { recordBatonEnd } from "./participant-activity.state";

type Db = Pick<MutationCtx, "db">;
type Turn = NonNullable<Doc<"run_turn_projections">["open_turn"]>;
type HeldBaton = Pick<Doc<"claims">, "holder" | "token">;
type Baton = { run: number; holder: Id<"users">; token: number; now: number };

export const BATON_CONVERTED_FAILURE = "BATON_CONVERTED";

export function starterClaimToken(
  turn: Turn,
  held: HeldBaton | null,
  message: Doc<"pending_messages">,
  run: number,
): number | undefined {
  const token = turn.starter_claim_token;
  const observed = message.delivery_observed_turn;
  return token !== undefined &&
    message.delivery_intent === "steer" &&
    message.delivery_baton_token === null &&
    message.human === true &&
    message.origin === undefined &&
    message.from_conversation_id === undefined &&
    observed?.run === run &&
    observed.id === turn.id &&
    observed.start_event_seq === turn.start_event_seq &&
    turn.starter?.kind === "person" &&
    turn.starter.id === message.from_user_id &&
    held?.holder === message.from_user_id &&
    held.token === token
    ? token
    : undefined;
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
    starterClaimToken(turn, baton, message, baton.run) !== undefined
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
  const starterHolds =
    turn.starter?.kind === "person" && turn.starter.id === baton.holder;
  const converted: Turn = {
    ...turn,
    baton_converted: true,
    ...(starterHolds && { starter_claim_token: baton.token }),
  };
  await recordBatonEnd(
    ctx.db,
    projection.conversation_id,
    turn,
    converted,
    baton.now,
  );
  await ctx.db.patch(projection._id, { open_turn: converted });
  if (!starterHolds) return;
  const claimed = await claimedStarterSteer(ctx, head, converted, baton);
  if (claimed)
    await requeueDeliveryBeforeEffect(
      ctx,
      head._id,
      claimed.message,
      claimed.attempt._id,
      {
        failure_code: BATON_CONVERTED_FAILURE,
        failure_message: "baton-converted",
        completed_at: baton.now,
      },
    );
}
