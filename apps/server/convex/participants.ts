import { getAuthUserId } from "@convex-dev/auth/server";
import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import { isHostedAgentType } from "@codecast/agent-clients/agentClients";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { internalMutation, mutation, query } from "./functions";
import { checkConversationAccess } from "./privacy";
import { sessionRunnerOf, sessionStartOf } from "./lib/sessionStarts";
import { isSessionOwner } from "./sessionOwners";
import { executionBinding, executionHead } from "./lib/execution-binding.state";
import {
  hasOwnerStanding,
  participantStanding,
  sessionOwnerOf,
  type ParticipantStanding,
} from "./lib/participant-access.rules";
import {
  clearRungRequest,
  endTeamLeases,
  endTeamMemberBatonsPage,
  purgeTeamParticipantRows,
  type TypePins,
  writeParticipantRung,
  writeRungRequest,
  writeSenderSteer,
} from "./lib/participant-rung.state";
import {
  atLeast,
  participantRungValidator,
  rungRank,
  type GrantedRung,
  type Rung,
} from "./lib/participant-rungs.rules";
import { isNestingChild } from "./lib/session-nesting.rules";

const PARTICIPANT_LIST_LIMIT = 100;
const forbidden = { status: "forbidden" } as const;

async function conversationFor(
  ctx: Pick<QueryCtx, "db">,
  id: string,
): Promise<Doc<"conversations"> | null> {
  const conversationId = ctx.db.normalizeId("conversations", id);
  return conversationId ? await ctx.db.get(conversationId) : null;
}

async function ownerContext(
  ctx: Pick<MutationCtx, "db">,
  conversationId: Id<"conversations">,
  targetId: Id<"users">,
) {
  const caller = await getAuthUserId(ctx as MutationCtx);
  const conversation = caller ? await ctx.db.get(conversationId) : null;
  if (!caller || !conversation || caller === targetId) return null;
  const mine = await participantStanding(ctx, caller, conversation);
  if (mine?.rung !== "owner") return null;
  const theirs = await participantStanding(ctx, targetId, conversation);
  if (!theirs || theirs.access === "owner") return null;
  return { caller, conversation, theirs };
}

function rungCanBeGranted(
  conversation: Doc<"conversations">,
  target: ParticipantStanding,
  rung: GrantedRung,
) {
  if (isHostedAgentType(conversation.agent_type) && atLeast(rung, "drive"))
    return false;
  return (
    rung !== "type" ||
    (target.access === "team" &&
      !!conversation.team_id &&
      conversation.team_visibility !== "private")
  );
}

async function parentRungCap(
  ctx: Pick<QueryCtx, "db">,
  userId: Id<"users">,
  conversation: Doc<"conversations">,
): Promise<Rung | "none" | "uncapped"> {
  if (!isNestingChild(conversation) || !conversation.parent_conversation_id)
    return "uncapped";
  const parent = await ctx.db.get(conversation.parent_conversation_id);
  if (!parent) return "none";
  return (await participantStanding(ctx, userId, parent))?.rung ?? "none";
}

function withinParentCap(
  rung: GrantedRung,
  cap: Rung | "none" | "uncapped",
): boolean {
  return (
    cap === "uncapped" || (cap !== "none" && rungRank(rung) <= rungRank(cap))
  );
}

function mayGrantRung(
  conversation: Doc<"conversations">,
  caller: Id<"users">,
  target: ParticipantStanding,
  rung: GrantedRung,
) {
  return (
    rungCanBeGranted(conversation, target, rung) &&
    (rung !== "type" || conversation.user_id === caller)
  );
}

function teamMembership(
  ctx: Pick<QueryCtx, "db">,
  userId: Id<"users">,
  teamId: Id<"teams">,
) {
  return ctx.db
    .query("team_memberships")
    .withIndex("by_user_team", (q) =>
      q.eq("user_id", userId).eq("team_id", teamId),
    )
    .first();
}

async function typePins(
  ctx: Pick<QueryCtx, "db">,
  conversation: Doc<"conversations">,
  userId: Id<"users">,
  grantor: Id<"users">,
): Promise<TypePins | null> {
  if (!conversation.team_id || !conversation.owner_device_id) return null;
  const [membership, grantorMembership] = await Promise.all([
    teamMembership(ctx, userId, conversation.team_id),
    teamMembership(ctx, grantor, conversation.team_id),
  ]);
  return membership && grantorMembership
    ? {
        membership: membership._id,
        grantor_membership: grantorMembership._id,
        device_id: conversation.owner_device_id,
      }
    : null;
}

export const mine = query({
  args: { conversation_id: v.string() },
  handler: async (ctx, args) => {
    const user = await getAuthUserId(ctx);
    const conversation = user
      ? await conversationFor(ctx, args.conversation_id)
      : null;
    const standing =
      user && conversation
        ? await participantStanding(ctx, user, conversation)
        : null;
    if (!user || !conversation || !standing)
      return {
        rung: null,
        requested_rung: null,
        access: null,
        set_by_owner: false,
        can_request_drive: false,
      };
    const parentCap = await parentRungCap(ctx, user, conversation);
    return {
      rung: standing.rung,
      requested_rung: standing.row?.requested_rung ?? null,
      access: standing.access,
      set_by_owner: standing.row?.rung !== undefined,
      can_request_drive:
        atLeast(standing.rung, "drive") ||
        (rungCanBeGranted(conversation, standing, "drive") &&
          withinParentCap("drive", parentCap)),
    };
  },
});

export const requests = query({
  args: { conversation_id: v.string() },
  handler: async (ctx, args) => {
    const user = await getAuthUserId(ctx);
    const conversationId = ctx.db.normalizeId(
      "conversations",
      args.conversation_id,
    );
    if (!user || !conversationId) return [];
    const start = await sessionStartOf(ctx.db, conversationId);
    const runner =
      start?.user_id ?? (await sessionRunnerOf(ctx.db, conversationId));
    const owner = runner === user;
    if (!owner && !(await isSessionOwner(ctx, conversationId, user))) return [];
    const conversation =
      start && !start.subagent && owner
        ? null
        : await ctx.db.get(conversationId);
    if (
      !owner &&
      (!conversation || !(await hasOwnerStanding(ctx, user, conversation)))
    )
      return [];
    const rows = await ctx.db
      .query("session_participants")
      .withIndex("by_conversation_user", (q) =>
        q.eq("conversation_id", conversationId),
      )
      .take(PARTICIPANT_LIST_LIMIT);
    const people = await Promise.all(
      rows.map(async (row) => {
        if (!row.user_id) return null;
        const person = await ctx.db.get(row.user_id);
        const cap = conversation
          ? await parentRungCap(ctx, row.user_id, conversation)
          : "uncapped";
        const cappedRung =
          cap === "none"
            ? null
            : row.rung &&
                cap !== "uncapped" &&
                rungRank(row.rung) > rungRank(cap)
              ? cap
              : (row.rung ?? null);
        return {
          participant_id: row._id,
          user_id: row.user_id,
          name: person?.name?.trim() || person?.github_username || "A teammate",
          image: person?.image || person?.github_avatar_url,
          rung: cappedRung,
          requested_rung: row.requested_rung ?? null,
          requested_at: row.requested_at ?? null,
          updated_at: row.updated_at,
        };
      }),
    );
    return people
      .filter((row) => row !== null)
      .sort((a, b) => b.updated_at - a.updated_at);
  },
});

export const request = mutation({
  args: { conversation_id: v.string(), rung: participantRungValidator },
  handler: async (ctx, args) => {
    const user = await getAuthUserId(ctx);
    const conversation = user
      ? await conversationFor(ctx, args.conversation_id)
      : null;
    const standing =
      user && conversation
        ? await participantStanding(ctx, user, conversation)
        : null;
    if (
      !user ||
      !conversation ||
      !standing ||
      standing.access === "owner" ||
      !rungCanBeGranted(conversation, standing, args.rung) ||
      !withinParentCap(args.rung, await parentRungCap(ctx, user, conversation))
    )
      return forbidden;
    if (rungRank(standing.rung) >= rungRank(args.rung))
      return { status: "held", rung: standing.rung } as const;
    if (standing.row?.requested_rung === args.rung)
      return { status: "requested", rung: standing.rung } as const;
    const requestedAt = Date.now();
    const participantId = await writeRungRequest(
      ctx,
      conversation._id,
      user,
      args.rung,
      requestedAt,
    );
    const person = await ctx.db.get(user);
    const name =
      person?.name?.trim() || person?.github_username || "A teammate";
    try {
      await ctx.runMutation(internal.notificationRouter.emit, {
        event_type: "needs_you" as const,
        actor_user_id: user,
        entity_type: "conversation" as const,
        entity_id: conversation._id.toString(),
        message: `${name} asks to ${args.rung} in this session`,
        conversation_id: conversation._id,
        participant_id: participantId,
        participant_requested_at: requestedAt,
        direct_recipient_id: sessionOwnerOf(conversation),
      });
    } catch {}
    return { status: "requested", rung: standing.rung } as const;
  },
});

export const grant = mutation({
  args: {
    conversation_id: v.id("conversations"),
    user_id: v.id("users"),
    rung: participantRungValidator,
    requested_at: v.union(v.number(), v.null()),
  },
  handler: async (ctx, args) => {
    const owner = await ownerContext(ctx, args.conversation_id, args.user_id);
    if (
      !owner ||
      !mayGrantRung(
        owner.conversation,
        owner.caller,
        owner.theirs,
        args.rung,
      ) ||
      !withinParentCap(
        args.rung,
        await parentRungCap(ctx, args.user_id, owner.conversation),
      )
    )
      return forbidden;
    if (rungRank(args.rung) < rungRank(owner.theirs.rung)) return forbidden;
    const prior = owner.theirs.row;
    if (
      args.requested_at !== null &&
      (prior?.requested_at !== args.requested_at ||
        prior.requested_rung !== args.rung)
    )
      return { status: "stale", rung: owner.theirs.rung } as const;
    if (
      args.rung !== "type" &&
      owner.theirs.rung === args.rung &&
      prior?.requested_rung === undefined
    )
      return { status: "granted", rung: args.rung } as const;
    const pins =
      args.rung === "type"
        ? await typePins(ctx, owner.conversation, args.user_id, owner.caller)
        : undefined;
    if (args.rung === "type" && !pins) return forbidden;
    const row = await writeParticipantRung(
      ctx,
      args.conversation_id,
      args.user_id,
      args.rung,
      owner.caller,
      Date.now(),
      pins ?? undefined,
    );
    return { status: "granted", rung: row.rung! } as const;
  },
});

export const refuse = mutation({
  args: {
    conversation_id: v.id("conversations"),
    user_id: v.id("users"),
    requested_at: v.number(),
  },
  handler: async (ctx, args) => {
    const owner = await ownerContext(ctx, args.conversation_id, args.user_id);
    if (!owner) return forbidden;
    const row = owner.theirs.row;
    if (!row || row.requested_at !== args.requested_at)
      return { status: "stale", rung: owner.theirs.rung } as const;
    await clearRungRequest(ctx, row, Date.now());
    return { status: "refused", rung: owner.theirs.rung } as const;
  },
});

export const lower = mutation({
  args: {
    conversation_id: v.id("conversations"),
    user_id: v.id("users"),
    rung: participantRungValidator,
  },
  handler: async (ctx, args) => {
    const owner = await ownerContext(ctx, args.conversation_id, args.user_id);
    if (!owner) return forbidden;
    const currentRung = owner.theirs.row?.rung ?? owner.theirs.rung;
    if (rungRank(args.rung) >= rungRank(currentRung)) return forbidden;
    await writeParticipantRung(
      ctx,
      args.conversation_id,
      args.user_id,
      args.rung,
      owner.caller,
      Date.now(),
    );
    return { status: "lowered", rung: args.rung } as const;
  },
});

export const setSenderSteer = mutation({
  args: {
    conversation_id: v.id("conversations"),
    sender_conversation_id: v.id("conversations"),
    steer: v.boolean(),
  },
  handler: async (ctx, args) => {
    const caller = await getAuthUserId(ctx);
    const conversation = caller ? await ctx.db.get(args.conversation_id) : null;
    if (
      !caller ||
      !conversation ||
      (await participantStanding(ctx, caller, conversation))?.rung !==
        "owner" ||
      args.sender_conversation_id === conversation._id
    )
      return forbidden;
    if (args.steer) {
      const head = await executionHead(ctx, conversation._id);
      const binding =
        head?.current_epoch === undefined
          ? null
          : await executionBinding(ctx, conversation._id, head.current_epoch);
      const sender = await ctx.db.get(args.sender_conversation_id);
      if (
        head?.protocol_state !== "fenced" ||
        !binding?.required_capabilities.includes(STEER_BATON_CAPABILITY) ||
        !sender ||
        (await checkConversationAccess(ctx, caller, sender)) === "denied"
      )
        return forbidden;
    }
    await writeSenderSteer(
      ctx,
      conversation._id,
      args.sender_conversation_id,
      args.steer,
      caller,
      Date.now(),
    );
    return { status: args.steer ? "granted" : "lowered" } as const;
  },
});

export const purgeTeamMemberRows = internalMutation({
  args: {
    team_id: v.id("teams"),
    user_id: v.id("users"),
    phase: v.union(v.literal("person"), v.literal("granted")),
    cursor: v.union(v.string(), v.null()),
    cutoff: v.number(),
  },
  handler: async (ctx, args) => {
    const next = await purgeTeamParticipantRows(
      ctx,
      args.user_id,
      args.team_id,
      { phase: args.phase, cursor: args.cursor, cutoff: args.cutoff },
    );
    if (next !== null)
      await ctx.scheduler.runAfter(
        0,
        internal.participants.purgeTeamMemberRows,
        { team_id: args.team_id, user_id: args.user_id, ...next },
      );
  },
});

export const endTeamMemberClaims = internalMutation({
  args: {
    team_id: v.id("teams"),
    user_id: v.id("users"),
    after: v.number(),
  },
  handler: async (ctx, args) => {
    const next = await endTeamLeases(
      ctx,
      args.user_id,
      args.team_id,
      args.after,
    );
    if (next !== null)
      await ctx.scheduler.runAfter(
        0,
        internal.participants.endTeamMemberClaims,
        { ...args, after: next },
      );
  },
});

export const endTeamMemberBatons = internalMutation({
  args: {
    team_id: v.id("teams"),
    user_id: v.id("users"),
    after: v.number(),
  },
  handler: async (ctx, args) => {
    const after = await endTeamMemberBatonsPage(
      ctx,
      args.user_id,
      args.team_id,
      args.after,
    );
    if (after !== null)
      await ctx.scheduler.runAfter(
        0,
        internal.participants.endTeamMemberBatons,
        {
          ...args,
          after,
        },
      );
  },
});
