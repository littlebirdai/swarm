import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import {
  participantStanding,
  type ParticipantStanding,
} from "./participant-access.rules";

type ReadCtx = { db: DatabaseReader };

export async function holdsTypeGrant(
  ctx: ReadCtx,
  standing: ParticipantStanding,
  user: Id<"users">,
  machineOwner: Id<"users">,
  conversation: Doc<"conversations">,
) {
  const row = standing.row;
  if (
    standing.access !== "team" ||
    standing.rung !== "type" ||
    !row?.membership ||
    !row.grantor_membership ||
    row.granted_by !== machineOwner ||
    row.device_id !== conversation.owner_device_id
  )
    return false;
  const [membership, grantorMembership] = await Promise.all([
    ctx.db.get(row.membership),
    ctx.db.get(row.grantor_membership),
  ]);
  return (
    membership?.user_id === user &&
    membership.team_id === conversation.team_id &&
    grantorMembership?.user_id === machineOwner &&
    grantorMembership.team_id === conversation.team_id
  );
}

export async function typeStanding(
  ctx: ReadCtx,
  user: Id<"users">,
  conversation: Doc<"conversations">,
): Promise<ParticipantStanding | null> {
  if (
    !conversation.team_id ||
    conversation.team_visibility === "private" ||
    user === conversation.user_id
  )
    return null;
  const standing = await participantStanding(ctx, user, conversation);
  return standing &&
    (await holdsTypeGrant(
      ctx,
      standing,
      user,
      conversation.user_id,
      conversation,
    ))
    ? standing
    : null;
}
