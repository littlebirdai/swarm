import { isHostedAgentType } from "@codecast/agent-clients/agentClients";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { checkConversationAccess } from "../privacy";
import {
  ACTION_RUNG,
  atLeast,
  rungRank,
  type GrantedRung,
  type Rung,
  type SessionAction,
} from "./participant-rungs.rules";
import {
  MAX_SESSION_NESTING_DEPTH,
  isNestingChild,
} from "./session-nesting.rules";

type ReadCtx = { db: DatabaseReader };
type SessionConversation = Parameters<typeof checkConversationAccess>[2] & {
  _id: Id<"conversations">;
  agent_type?: string | null;
};

export type ParticipantStanding = {
  access: "owner" | "team" | "shared";
  rung: Rung;
  row: Doc<"session_participants"> | null;
};

export function participantRow(
  db: DatabaseReader,
  conversationId: Id<"conversations">,
  userId: Id<"users">,
) {
  return db
    .query("session_participants")
    .withIndex("by_conversation_user", (q) =>
      q.eq("conversation_id", conversationId).eq("user_id", userId),
    )
    .unique();
}

export function senderParticipantRow(
  db: DatabaseReader,
  conversationId: Id<"conversations">,
  senderId: Id<"conversations">,
) {
  return db
    .query("session_participants")
    .withIndex("by_conversation_sender", (q) =>
      q
        .eq("conversation_id", conversationId)
        .eq("sender_conversation_id", senderId),
    )
    .unique();
}

export function defaultRung(access: "team" | "shared"): GrantedRung {
  return access === "team" ? "drive" : "view";
}

export function sessionOwnerOf(conversation: {
  user_id: Id<"users">;
  owner_user_id?: Id<"users">;
}): Id<"users"> {
  return conversation.owner_user_id ?? conversation.user_id;
}

export async function participantStanding(
  ctx: ReadCtx,
  userId: Id<"users">,
  conversation: SessionConversation,
  depth = 0,
): Promise<ParticipantStanding | null> {
  const access = await checkConversationAccess(ctx, userId, conversation);
  if (access === "denied") return null;
  if (access === "owner") return { access, rung: "owner", row: null };
  const row = await participantRow(ctx.db, conversation._id, userId);
  const rung = row?.rung ?? defaultRung(access);
  let capped: Rung =
    isHostedAgentType(conversation.agent_type) && atLeast(rung, "drive")
      ? "suggest"
      : rung;
  if (
    depth < MAX_SESSION_NESTING_DEPTH &&
    isNestingChild(conversation) &&
    conversation.parent_conversation_id
  ) {
    const parent = await ctx.db.get(conversation.parent_conversation_id);
    if (parent) {
      const parentStanding = await participantStanding(
        ctx,
        userId,
        parent,
        depth + 1,
      );
      if (!parentStanding) return null;
      if (rungRank(capped) > rungRank(parentStanding.rung))
        capped = parentStanding.rung;
    }
  }
  return { access, rung: capped, row };
}

export async function sessionRung(
  ctx: ReadCtx,
  userId: Id<"users">,
  conversation: SessionConversation,
): Promise<Rung | null> {
  return (await participantStanding(ctx, userId, conversation))?.rung ?? null;
}

export async function mayActInSession(
  ctx: ReadCtx,
  userId: Id<"users">,
  conversation: SessionConversation,
  action: SessionAction,
): Promise<boolean> {
  return atLeast(
    await sessionRung(ctx, userId, conversation),
    ACTION_RUNG[action],
  );
}

export async function senderSteerRevision(
  ctx: ReadCtx,
  conversation: Pick<Doc<"conversations">, "_id" | "user_id" | "owner_user_id">,
  senderId: Id<"conversations">,
): Promise<number | undefined> {
  const row = await senderParticipantRow(ctx.db, conversation._id, senderId);
  return row?.rung === "drive" &&
    row.granted_by === sessionOwnerOf(conversation)
    ? row.revision
    : undefined;
}

type OpenTurn = NonNullable<Doc<"run_turn_projections">["open_turn"]>;

export async function impliedTurnDriver(
  ctx: ReadCtx,
  conversationId: Id<"conversations">,
  turn: Pick<OpenTurn, "starter" | "baton_converted"> | null | undefined,
): Promise<Id<"users"> | null> {
  if (turn?.starter?.kind !== "person" || turn.baton_converted) return null;
  const starter = ctx.db.normalizeId("users", turn.starter.id);
  const conversation = starter ? await ctx.db.get(conversationId) : null;
  return starter &&
    conversation &&
    (await mayActInSession(ctx, starter, conversation, "steer"))
    ? starter
    : null;
}
