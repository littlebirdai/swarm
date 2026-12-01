import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseWriter } from "../_generated/server";
import { clearClaim, findClaim } from "./claims";
import { deleteTerminalViewer } from "./terminalWatchRows";
import {
  participantRow,
  participantStanding,
  senderParticipantRow,
  senderSteerRevision,
  sessionOwnerOf,
} from "./participant-access.rules";
import { atLeast, rungRank, type GrantedRung } from "./participant-rungs.rules";
import { subtreeConversations } from "./session-nesting.rules";

type WriteCtx = { db: DatabaseWriter };

async function endHeldClaim(
  ctx: WriteCtx,
  conversationId: Id<"conversations">,
  userId: Id<"users">,
  kind: "steer" | "terminal",
) {
  const row = await findClaim(ctx.db, { kind, id: conversationId });
  if (row?.holder === userId) await clearClaim(ctx, row);
}

async function endImpliedBaton(
  ctx: WriteCtx,
  conversationId: Id<"conversations">,
  userId: Id<"users">,
) {
  const head = await ctx.db
    .query("conversation_execution_heads")
    .withIndex("by_conversation", (q) =>
      q.eq("conversation_id", conversationId),
    )
    .unique();
  const run = head?.current_epoch;
  if (run === undefined) return;
  const projection = await ctx.db
    .query("run_turn_projections")
    .withIndex("by_conversation_run", (q) =>
      q.eq("conversation_id", conversationId).eq("run", run),
    )
    .unique();
  const turn = projection?.open_turn;
  if (
    projection &&
    turn?.starter?.kind === "person" &&
    turn.starter.id === userId &&
    !turn.baton_converted
  )
    await ctx.db.patch(projection._id, {
      open_turn: { ...turn, baton_converted: true },
    });
}

export async function endLeasesAboveRung(
  ctx: WriteCtx,
  conversationId: Id<"conversations">,
  userId: Id<"users">,
  rung: GrantedRung,
) {
  if (!atLeast(rung, "drive")) {
    await endHeldClaim(ctx, conversationId, userId, "steer");
    await endImpliedBaton(ctx, conversationId, userId);
  }
  if (!atLeast(rung, "type")) {
    await endHeldClaim(ctx, conversationId, userId, "terminal");
    await endTerminalWatch(ctx, conversationId, userId);
  }
}

async function endTerminalWatch(
  ctx: WriteCtx,
  conversationId: Id<"conversations">,
  userId: Id<"users">,
) {
  const share = await ctx.db
    .query("terminal_watch_shares")
    .withIndex("by_conversation", (q) =>
      q.eq("conversation_id", conversationId),
    )
    .unique();
  if (!share) return;
  const rows = await ctx.db
    .query("terminal_watch_viewers")
    .withIndex("by_share_user", (q) =>
      q.eq("share", share._id).eq("user_id", userId),
    )
    .collect();
  for (const row of rows) await deleteTerminalViewer(ctx.db, row);
}

export type TypePins = {
  membership: Id<"team_memberships">;
  grantor_membership: Id<"team_memberships">;
  device_id: string;
};

export async function writeParticipantRung(
  ctx: WriteCtx,
  conversationId: Id<"conversations">,
  userId: Id<"users">,
  rung: GrantedRung,
  grantedBy: Id<"users">,
  now: number,
  pins?: TypePins,
): Promise<Doc<"session_participants">> {
  const prior = await participantRow(ctx.db, conversationId, userId);
  const fields = {
    rung,
    requested_rung: undefined,
    requested_at: undefined,
    granted_by: grantedBy,
    granted_at: now,
    active_at: now,
    membership: pins?.membership,
    grantor_membership: pins?.grantor_membership,
    device_id: pins?.device_id,
    updated_at: now,
  };
  if (prior) {
    await ctx.db.patch(prior._id, {
      ...fields,
      revision: prior.revision + 1,
    });
  } else {
    await ctx.db.insert("session_participants", {
      conversation_id: conversationId,
      user_id: userId,
      revision: 1,
      ...fields,
    });
  }
  await endLeasesAboveRung(ctx, conversationId, userId, rung);
  for (const descendant of await subtreeConversations(ctx.db, conversationId)) {
    if (String(descendant._id) === String(conversationId)) continue;
    await endLeasesAboveRung(ctx, descendant._id, userId, rung);
  }
  return (await participantRow(ctx.db, conversationId, userId))!;
}

export async function writeRungRequest(
  ctx: WriteCtx,
  conversationId: Id<"conversations">,
  userId: Id<"users">,
  rung: GrantedRung,
  now: number,
) {
  const prior = await participantRow(ctx.db, conversationId, userId);
  const fields = { requested_rung: rung, requested_at: now, updated_at: now };
  if (prior) {
    await ctx.db.patch(prior._id, fields);
    return prior._id;
  }
  return ctx.db.insert("session_participants", {
    conversation_id: conversationId,
    user_id: userId,
    revision: 0,
    ...fields,
  });
}

export async function clearRungRequest(
  ctx: WriteCtx,
  row: Doc<"session_participants">,
  now: number,
) {
  if (row.requested_rung === undefined) return false;
  await ctx.db.patch(row._id, {
    requested_rung: undefined,
    requested_at: undefined,
    updated_at: now,
  });
  return true;
}

export async function writeSenderSteer(
  ctx: WriteCtx,
  conversationId: Id<"conversations">,
  senderId: Id<"conversations">,
  steer: boolean,
  grantedBy: Id<"users">,
  now: number,
) {
  const prior = await senderParticipantRow(ctx.db, conversationId, senderId);
  const rung: GrantedRung | undefined = steer ? "drive" : undefined;
  if (prior?.rung === rung && prior?.granted_by === grantedBy) return;
  if (!prior) {
    if (!steer) return;
    await ctx.db.insert("session_participants", {
      conversation_id: conversationId,
      sender_conversation_id: senderId,
      rung,
      granted_by: grantedBy,
      granted_at: now,
      revision: 1,
      updated_at: now,
    });
    return;
  }
  await ctx.db.patch(prior._id, {
    rung,
    granted_by: grantedBy,
    granted_at: now,
    revision: prior.revision + 1,
    updated_at: now,
  });
}

const PURGE_PAGE = 100;
const PARTICIPANT_PURGE_PAGE = 16;

async function dropTypeGrant(ctx: WriteCtx, row: Doc<"session_participants">) {
  if (row.user_id)
    await endLeasesAboveRung(ctx, row.conversation_id, row.user_id, "drive");
  await ctx.db.delete(row._id);
}

export type PurgeStep = {
  phase: "person" | "granted";
  cursor: string | null;
  cutoff: number;
};

function grantedTypeRows(ctx: WriteCtx, userId: Id<"users">) {
  return ctx.db
    .query("session_participants")
    .withIndex("by_granted_by_rung", (q) =>
      q.eq("granted_by", userId).eq("rung", "type"),
    );
}

export async function endTeamLeases(
  ctx: WriteCtx,
  userId: Id<"users">,
  teamId: Id<"teams">,
  after: number | null,
): Promise<number | null> {
  const held = await ctx.db
    .query("claims")
    .withIndex("by_holder", (q) =>
      after === null
        ? q.eq("holder", userId)
        : q.eq("holder", userId).gt("_creationTime", after),
    )
    .take(PURGE_PAGE);
  for (const row of held) {
    if (!row.conversation_id || row.kind === "task") continue;
    const conversation = await ctx.db.get(row.conversation_id);
    if (!conversation || conversation.team_id === teamId)
      await clearClaim(ctx, row);
  }
  return held.length === PURGE_PAGE ? held.at(-1)!._creationTime : null;
}

export async function endPersonBatons(
  ctx: WriteCtx,
  userId: Id<"users">,
  limit: number,
  scope?: { teamId: Id<"teams">; after: number | null },
) {
  const rows = await ctx.db
    .query("run_turn_projections")
    .withIndex("by_open_turn_person_starter", (q) => {
      const starter = q.eq("open_turn_person_starter", userId);
      return scope?.after == null
        ? starter
        : starter.gt("_creationTime", scope.after);
    })
    .take(limit);
  for (const { _id, open_turn, conversation_id } of rows) {
    if (open_turn?.starter?.id !== userId || open_turn.baton_converted)
      continue;
    if (scope) {
      const conversation = await ctx.db.get(conversation_id);
      if (conversation && conversation.team_id !== scope.teamId) continue;
    }
    await ctx.db.patch(_id, {
      open_turn: { ...open_turn, baton_converted: true },
    });
  }
  return rows;
}

export async function endTeamMemberBatonsPage(
  ctx: WriteCtx,
  userId: Id<"users">,
  teamId: Id<"teams">,
  after: number | null,
) {
  const rows = await endPersonBatons(ctx, userId, PURGE_PAGE, {
    teamId,
    after,
  });
  return rows.length === PURGE_PAGE ? rows.at(-1)!._creationTime : null;
}

export async function purgeTeamParticipantRows(
  ctx: WriteCtx,
  userId: Id<"users">,
  teamId: Id<"teams">,
  step: PurgeStep,
): Promise<PurgeStep | null> {
  const page =
    step.phase === "granted"
      ? await grantedTypeRows(ctx, userId).paginate({
          cursor: step.cursor,
          numItems: PARTICIPANT_PURGE_PAGE,
          maximumRowsRead: PARTICIPANT_PURGE_PAGE,
        })
      : await ctx.db
          .query("session_participants")
          .withIndex("by_user", (q) =>
            step.cursor === null
              ? q.eq("user_id", userId)
              : q
                  .eq("user_id", userId)
                  .gt("_creationTime", Number(step.cursor)),
          )
          .take(PARTICIPANT_PURGE_PAGE)
          .then((rows) => ({
            page: rows,
            isDone: rows.length < PARTICIPANT_PURGE_PAGE,
            continueCursor: String(rows.at(-1)?._creationTime ?? ""),
          }));
  for (const row of page.page) {
    if (row.updated_at > step.cutoff) continue;
    const conversation = await ctx.db.get(row.conversation_id);
    if (conversation && conversation.team_id !== teamId) continue;
    if (step.phase === "granted") await dropTypeGrant(ctx, row);
    else {
      await endLeasesAboveRung(ctx, row.conversation_id, userId, "view");
      await ctx.db.delete(row._id);
    }
  }
  if (!page.isDone) return { ...step, cursor: page.continueCursor };
  if (step.phase === "granted") return null;
  return (await grantedTypeRows(ctx, userId).first())
    ? { phase: "granted", cursor: null, cutoff: step.cutoff }
    : null;
}

export async function mergeParticipantGrantor(
  ctx: WriteCtx,
  row: Doc<"session_participants">,
  toUserId: Id<"users">,
) {
  if (row.rung === "type") await dropTypeGrant(ctx, row);
  else await ctx.db.patch(row._id, { granted_by: toUserId });
  const conversation = await ctx.db.get(row.conversation_id);
  if (conversation) await recheckLeases(ctx, conversation);
}

export async function mergeParticipantRow(
  ctx: WriteCtx,
  row: Doc<"session_participants">,
  toUserId: Id<"users">,
  now: number,
) {
  await endLeasesAboveRung(ctx, row.conversation_id, row.user_id!, "view");
  await ctx.db.delete(row._id);
  const carried = row.rung;
  const conversation = carried ? await ctx.db.get(row.conversation_id) : null;
  if (!carried || !conversation) return;
  const survivor = await participantStanding(ctx, toUserId, conversation);
  if (
    !survivor ||
    survivor.access === "owner" ||
    rungRank(carried) >= rungRank(survivor.rung)
  )
    return;
  await writeParticipantRung(
    ctx,
    row.conversation_id,
    toUserId,
    carried,
    row.granted_by ?? sessionOwnerOf(conversation),
    now,
  );
}

export async function releaseGrantsBy(
  ctx: WriteCtx,
  grantorId: Id<"users">,
  budget: number,
): Promise<number> {
  const rows = await ctx.db
    .query("session_participants")
    .withIndex("by_granted_by_rung", (q) => q.eq("granted_by", grantorId))
    .take(budget);
  for (const row of rows) {
    const conversation = await ctx.db.get(row.conversation_id);
    if (!conversation) {
      await ctx.db.delete(row._id);
      continue;
    }
    if (
      row.user_id &&
      (row.rung === "view" || row.rung === "suggest") &&
      conversation.team_id
    ) {
      await ctx.db.patch(row._id, { granted_by: undefined });
      continue;
    }
    await ctx.db.delete(row._id);
    if (!row.user_id || row.rung === undefined) continue;
    const remaining =
      (await participantStanding(ctx, row.user_id, conversation))?.rung ??
      "view";
    if (remaining !== "owner")
      await endLeasesAboveRung(
        ctx,
        row.conversation_id,
        row.user_id,
        remaining,
      );
  }
  return rows.length;
}

export async function recheckLeases(
  ctx: WriteCtx,
  conversation: Doc<"conversations">,
) {
  const claims = await ctx.db
    .query("claims")
    .withIndex("by_conversation_kind", (q) =>
      q.eq("conversation_id", conversation._id),
    )
    .collect();
  const standing = new Map<
    Id<"users">,
    ReturnType<typeof participantStanding>
  >();
  function holderStanding(user: Id<"users">) {
    let result = standing.get(user);
    if (!result) {
      result = participantStanding(ctx, user, conversation);
      standing.set(user, result);
    }
    return result;
  }
  const typeGrants = await ctx.db
    .query("session_participants")
    .withIndex("by_conversation_rung", (q) =>
      q.eq("conversation_id", conversation._id).eq("rung", "type"),
    )
    .collect();
  for (const grant of typeGrants) {
    if (!grant.user_id) continue;
    const holder = await holderStanding(grant.user_id);
    if (
      holder?.access !== "shared" &&
      atLeast(holder?.rung, "type") &&
      grant.device_id === conversation.owner_device_id
    )
      continue;
    await dropTypeGrant(ctx, grant);
    standing.delete(grant.user_id);
  }
  const driveGrants = await ctx.db
    .query("session_participants")
    .withIndex("by_conversation_rung", (q) =>
      q.eq("conversation_id", conversation._id).eq("rung", "drive"),
    )
    .collect();
  for (const grant of driveGrants) {
    const sender = grant.sender_conversation_id;
    if (
      !sender ||
      (await senderSteerRevision(ctx, conversation, sender)) !== undefined
    )
      continue;
    await writeSenderSteer(
      ctx,
      conversation._id,
      sender,
      false,
      grant.granted_by ?? conversation.user_id,
      Date.now(),
    );
  }
  for (const claim of claims) {
    if (!claim.holder || claim.kind === "task") continue;
    const holder = await holderStanding(claim.holder);
    if (!atLeast(holder?.rung, claim.kind === "steer" ? "drive" : "type")) {
      await clearClaim(ctx, claim);
    }
  }
  const share = await ctx.db
    .query("terminal_watch_shares")
    .withIndex("by_conversation", (q) =>
      q.eq("conversation_id", conversation._id),
    )
    .unique();
  if (share) {
    const viewers = await ctx.db
      .query("terminal_watch_viewers")
      .withIndex("by_share_user", (q) => q.eq("share", share._id))
      .collect();
    for (const viewer of viewers) {
      if (!atLeast((await holderStanding(viewer.user_id))?.rung, "type")) {
        await deleteTerminalViewer(ctx.db, viewer);
      }
    }
  }
  const turns = await ctx.db
    .query("run_turn_projections")
    .withIndex("by_conversation_run", (q) =>
      q.eq("conversation_id", conversation._id),
    )
    .collect();
  for (const projection of turns) {
    const turn = projection.open_turn;
    if (turn?.starter?.kind !== "person" || turn.baton_converted) continue;
    const user = ctx.db.normalizeId("users", turn.starter.id);
    if (!user || !atLeast((await holderStanding(user))?.rung, "drive")) {
      await ctx.db.patch(projection._id, {
        open_turn: { ...turn, baton_converted: true },
      });
    }
  }
}
