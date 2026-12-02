import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import { endMembership } from "./teamMembershipEnd";
import { teamSsoConfig } from "./teamSsoConfig";
import { decommissionAnchorRow } from "../anchors";
import { TEAM_RECORDINGS_PURGE_GRACE_MS } from "./r2";
import { stopTeamRecordings } from "./callRecordingRuns";

// Retire a team: end every membership, drop every directory mapping to it,
// decommission its anchors, and leave the row as a tombstone (deleted_at) that
// carries the roster for a later restore. The team's shared work stays in the
// database under a key nobody holds any more; its call recordings do not
// (callRecordings.purgeTeamRecordings).
export async function retireTeam(
  ctx: { db: any; scheduler: any },
  team: { _id: Id<"teams">; name: string },
  actorId: Id<"users"> | undefined,
  { keepTerminalRows = false }: { keepTerminalRows?: boolean } = {},
): Promise<{ members: number; anchors: number }> {
  const now = Date.now();
  const memberships = await ctx.db
    .query("team_memberships")
    .withIndex("by_team_id", (q: any) => q.eq("team_id", team._id))
    .collect();
  const roster = memberships.map((m: any) => ({
    user_id: m.user_id,
    role: m.role,
    joined_at: m.joined_at ?? now,
    visibility: m.visibility,
    visibility_history: m.visibility_history,
  }));
  // The tombstone lands first so the roster survives even if a later step
  // throws; the whole mutation is one transaction either way.
  await ctx.db.patch(team._id, {
    deleted_at: now,
    deleted_by: actorId,
    deleted_members: roster,
    invite_code_expires_at: now,
  });
  for (const m of memberships)
    await endMembership(ctx, m.user_id, team._id, actorId, "team");
  const sso = await teamSsoConfig(ctx, team._id);
  if (sso) await ctx.db.delete(sso._id);
  if (!keepTerminalRows)
    await ctx.scheduler.runAfter(0, internal.terminalWatch.purgeTeamRows, {
      team_id: team._id,
    });
  // Mappings owned by non-members (a user removed earlier, a mapping created
  // before their membership ended) would otherwise outlive the team.
  const strays = await ctx.db
    .query("directory_team_mappings")
    .withIndex("by_team_id", (q: any) => q.eq("team_id", team._id))
    .collect();
  for (const dm of strays) await ctx.db.delete(dm._id);
  const anchors = await ctx.db
    .query("anchors")
    .withIndex("by_team", (q: any) => q.eq("team_id", team._id))
    .collect();
  let retired = 0;
  for (const anchor of anchors) {
    if (anchor.status === "decommissioned") continue;
    await decommissionAnchorRow(ctx, anchor);
    retired++;
  }
  // A recording running in one of its rooms stops now: LiveKit would film on
  // until the room empties, and the purge below skips a call still recording.
  await stopTeamRecordings(ctx, team._id);
  // Pictures shared from its calls are public storage URLs nothing can gate,
  // so they go now, a page of calls at a time, rather than serving through
  // the restore window (the calls' public links already stop at the
  // tombstone, lib/callRecordingRuns.callTeamRetired).
  await ctx.scheduler.runAfter(0, internal.callRecordings.purgeTeamRecordings, {
    team_id: team._id,
    frames: true,
  });
  // The team's call recordings (video of its meetings, guests included) leave
  // the private bucket once the restore window has passed. The sweep checks
  // the tombstone again when it runs, so a restored team keeps them.
  await ctx.scheduler.runAfter(
    TEAM_RECORDINGS_PURGE_GRACE_MS,
    internal.callRecordings.purgeTeamRecordings,
    { team_id: team._id },
  );
  return { members: memberships.length, anchors: retired };
}
