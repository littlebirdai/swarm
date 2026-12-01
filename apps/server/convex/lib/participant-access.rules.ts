import { conversationAccessReader } from "./conversation-access.rules";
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
): Promise<ParticipantStanding | null> {
  const reader = conversationAccessReader(ctx, userId);
  async function standing(
    node: SessionConversation,
    depth: number,
  ): Promise<ParticipantStanding | null> {
    const access = await reader.read(node);
    if (access === "denied") return null;
    if (node.user_id === userId) return { access, rung: "owner", row: null };
    const row = await participantRow(ctx.db, node._id, userId);
    let rung =
      (row?.rung as Rung | undefined) ??
      (access === "owner" ? "owner" : defaultRung(access));
    if (isHostedAgentType(node.agent_type) && atLeast(rung, "drive"))
      rung = "suggest";
    if (isNestingChild(node)) {
      if (depth >= MAX_SESSION_NESTING_DEPTH || !node.parent_conversation_id)
        return null;
      const parent = await reader.get(node.parent_conversation_id);
      const cap = parent ? await standing(parent, depth + 1) : null;
      if (!cap) return null;
      if (rungRank(cap.rung) < rungRank(rung)) rung = cap.rung;
    }
    return { access, rung, row };
  }
  return standing(conversation, 0);
}

export async function hasOwnerStanding(
  ctx: ReadCtx,
  viewer: Id<"users">,
  conversation: SessionConversation,
) {
  return isNestingChild(conversation)
    ? (await participantStanding(ctx, viewer, conversation))?.rung === "owner"
    : (await checkConversationAccess(
        ctx,
        viewer,
        conversation,
        undefined,
        false,
      )) === "owner";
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
  conversation: Pick<
    Doc<"conversations">,
    "_id" | "parent_conversation_id" | "parent_message_uuid"
  >,
  senderId: Id<"conversations">,
): Promise<number | undefined> {
  let node = conversation;
  let revision: number | undefined;
  for (let depth = 0; depth <= MAX_SESSION_NESTING_DEPTH; depth++) {
    const row = await senderParticipantRow(ctx.db, node._id, senderId);
    if (row?.rung !== "drive") return undefined;
    revision ??= row.revision;
    if (!isNestingChild(node) || !node.parent_conversation_id) return revision;
    const parent = await ctx.db.get(node.parent_conversation_id);
    if (!parent) return undefined;
    node = parent;
  }
  return undefined;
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
