import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { canSendProductMessage } from "../pendingMessages";
import { findClaim } from "./claims";
import {
  teamApprovalEntry,
  type ApprovalLayers,
} from "@codecast/policy/approval-policy";
import { permissionProjectKey } from "./permissionRules";

type Card = Doc<"pending_permissions">;

export function rememberableAllowRules(
  conversation: Doc<"conversations">,
  card: Card,
  policy: ApprovalLayers,
) {
  const aspects = card.aspects;
  if (
    card.kind !== "permission" ||
    !permissionProjectKey(conversation) ||
    aspects.some(
      (aspect) =>
        aspect.opaque ||
        aspect.class === "opaque" ||
        aspect.class === "protected" ||
        !aspect.always.length ||
        teamApprovalEntry(aspect.permission, policy)?.enforcement === "team",
    )
  )
    return [];
  return aspects.flatMap(({ permission, always }) =>
    always.map((pattern) => ({ permission, pattern })),
  );
}

export async function cardAnswerer(
  ctx: QueryCtx,
  conversation: Doc<"conversations">,
  card: Card,
) {
  if (
    card.kind !== "question_routine" ||
    conversation.execution_protocol_state !== "fenced"
  )
    return conversation.user_id;
  const claim = await findClaim(ctx.db, {
    kind: "steer",
    id: conversation._id,
  });
  const projection = card.run_id
    ? await ctx.db
        .query("run_turn_projections")
        .withIndex("by_conversation_run", (q) =>
          q
            .eq("conversation_id", conversation._id)
            .eq("run", Number(card.run_id?.split(":").at(-1))),
        )
        .unique()
    : null;
  const turn =
    projection?.open_turn?.id === card.fenced_prompt_turn_id
      ? projection?.open_turn
      : null;
  const starter =
    turn && !turn.baton_converted && turn.starter?.kind === "person"
      ? ctx.db.normalizeId("users", turn.starter.id)
      : null;
  const holder =
    claim?.holder && claim.lease_until > Date.now() ? claim.holder : starter;
  return holder && (await canSendProductMessage(ctx, holder, conversation))
    ? holder
    : conversation.user_id;
}
