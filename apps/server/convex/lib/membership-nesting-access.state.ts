import { v, type Infer } from "convex/values";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { recheckLeases } from "./participant-rung.state";
import { sessionTreeLineage } from "./session-nesting.rules";

const PAGE_SIZE = 100;
export const membershipLeaseScan = v.object({
  userId: v.id("users"),
  teamId: v.id("teams"),
  phase: v.union(
    v.literal("runner"),
    v.literal("owner"),
    v.literal("steer"),
    v.literal("terminal"),
  ),
  cursor: v.union(v.string(), v.null()),
});

const nextPhase = {
  runner: "owner",
  owner: "steer",
  steer: "terminal",
  terminal: null,
} as const;

export async function recheckMembershipLeases(
  ctx: Pick<MutationCtx, "db"> & Partial<Pick<MutationCtx, "scheduler">>,
  scan: Infer<typeof membershipLeaseScan>,
) {
  const { userId, teamId, phase, cursor } = scan;
  const options = { cursor, numItems: PAGE_SIZE, maximumRowsRead: PAGE_SIZE };
  const page =
    phase === "runner"
      ? await ctx.db
          .query("conversations")
          .withIndex("by_user_status_updated", (q) =>
            q.eq("user_id", userId).eq("status", "active"),
          )
          .paginate(options)
      : phase === "owner"
        ? await ctx.db
            .query("session_owners")
            .withIndex("by_user", (q) => q.eq("user_id", userId))
            .paginate(options)
        : phase === "steer"
          ? await ctx.db
              .query("claims")
              .withIndex("by_kind_lease_until", (q) =>
                q.eq("kind", "steer").gt("lease_until", Date.now()),
              )
              .paginate(options)
          : await ctx.db
              .query("terminal_watch_shares")
              .withIndex("by_team", (q) => q.eq("team_id", teamId))
              .paginate(options);
  const seen = new Set<Id<"conversations">>();
  for (const record of page.page) {
    const session =
      "agent_type" in record
        ? record
        : record.conversation_id && (await ctx.db.get(record.conversation_id));
    if (!session || session.team_id !== teamId || seen.has(session._id)) {
      continue;
    }
    if (phase === "steer" || phase === "terminal") {
      const lineage = await sessionTreeLineage(ctx.db, session);
      let affected = false;
      for (const node of [session, ...lineage.ancestors]) {
        if (node.team_id !== teamId) break;
        if (node.user_id === userId || node.owner_user_id === userId) {
          affected = true;
          break;
        }
        const owner = await ctx.db
          .query("session_owners")
          .withIndex("by_conversation_user", (q) =>
            q.eq("conversation_id", node._id).eq("user_id", userId),
          )
          .first();
        if (owner) {
          affected = true;
          break;
        }
      }
      if (!affected) continue;
    }
    seen.add(session._id);
    await recheckLeases(ctx, session);
  }
  const following = page.isDone ? nextPhase[phase] : phase;
  if (following) {
    await ctx.scheduler?.runAfter(
      0,
      internal.teams.recheckMembershipLeasePage,
      {
        scan: {
          userId,
          teamId,
          phase: following,
          cursor: page.isDone ? null : page.continueCursor,
        },
      },
    );
  }
}
