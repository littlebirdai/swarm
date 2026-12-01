import type { Id } from "../_generated/dataModel";
import {
  getOwnerMembership,
  teamReadLevelSync,
  type AccessLevel,
  type ConversationForAccess,
} from "../privacy";
import { isSessionOwner } from "../sessionOwners";
import {
  effectiveMembershipVisibility,
  type MembershipVisibilityFacts,
} from "../teamVisibility";
import { shareLinkLive } from "./share-link-life.rules";
import { inheritedAncestorAccess } from "./session-nesting.rules";

type DbCtx = { db: any };

const accessRank = { denied: 0, shared: 1, team: 2, owner: 3 } as const;
const higherAccess = (left: AccessLevel, right: AccessLevel) =>
  accessRank[left] >= accessRank[right] ? left : right;

export function conversationAccessReader(
  ctx: DbCtx,
  viewer: Id<"users"> | null,
  token?: string | null,
) {
  const rows = new Map<string, Promise<any>>();
  const memberships = new Map<
    string,
    Promise<MembershipVisibilityFacts | null>
  >();
  const directResults = new Map<Id<"conversations">, Promise<AccessLevel>>();

  function get(id: string) {
    let row = rows.get(id);
    if (!row) {
      row = Promise.resolve(ctx.db.get(id));
      rows.set(id, row);
    }
    return row;
  }

  function membership(user: Id<"users">, team: Id<"teams">) {
    const key = `${user}:${team}`;
    let result = memberships.get(key);
    if (!result) {
      result = getOwnerMembership(ctx, user, team);
      memberships.set(key, result);
    }
    return result;
  }

  async function teamTier(
    row: ConversationForAccess,
  ): Promise<"team" | "denied"> {
    if (
      !row.team_id ||
      row.team_visibility === "private" ||
      (row.is_private !== false && !row.team_visibility)
    )
      return "denied";
    const owner = await membership(row.user_id, row.team_id);
    return teamReadLevelSync(
      row,
      effectiveMembershipVisibility(owner, row.started_at),
    ) === "content"
      ? "team"
      : "denied";
  }

  async function readDirect(row: ConversationForAccess): Promise<AccessLevel> {
    if (!viewer) return teamTier(row);
    if (row.user_id === viewer) return "owner";
    if (
      row.owner_user_id === viewer ||
      (row._id && (await isSessionOwner(ctx, row._id, viewer)))
    ) {
      const runner = await get(row.user_id);
      if (
        !runner?.is_bot ||
        !runner.team_id ||
        (await membership(viewer, runner.team_id))
      )
        return "owner";
    }
    if (row.team_id && (await membership(viewer, row.team_id))) {
      if ((await teamTier(row)) === "team") return "team";
      if (
        row._id &&
        (await ctx.db
          .query("conversation_read_grants")
          .withIndex("by_conversation_user", (q: any) =>
            q.eq("conversation_id", row._id).eq("user_id", viewer),
          )
          .first())
      )
        return "shared";
    }
    if (!row.share_token || !shareLinkLive(row)) return "denied";
    if (token === row.share_token) return "shared";
    if (!row._id) return "denied";
    const redemption = await ctx.db
      .query("share_redemptions")
      .withIndex("by_conversation_user", (q: any) =>
        q.eq("conversation_id", row._id).eq("user_id", viewer),
      )
      .first();
    return redemption?.token === row.share_token ? "shared" : "denied";
  }

  function direct(row: ConversationForAccess) {
    if (!row._id) return readDirect(row);
    let result = directResults.get(row._id);
    if (!result) {
      result = readDirect(row);
      directResults.set(row._id, result);
    }
    return result;
  }

  async function read(
    row: ConversationForAccess,
    inherit = true,
  ): Promise<AccessLevel> {
    const own = await direct(row);
    if (!inherit || accessRank[own] >= accessRank.team) return own;
    const inherited = await inheritedAncestorAccess<AccessLevel>(
      { get },
      row,
      async (ancestor) => {
        const level = await direct(ancestor);
        if (level !== "owner") return level;
        return viewer && row.team_id && (await membership(viewer, row.team_id))
          ? "team"
          : "shared";
      },
      "denied",
      higherAccess,
    );
    return higherAccess(own, inherited);
  }

  return { get, read };
}

export async function conversationTeamTier(
  ctx: DbCtx,
  conversation: ConversationForAccess,
): Promise<"team" | "denied"> {
  return (await conversationAccessReader(ctx, null).read(conversation)) ===
    "team"
    ? "team"
    : "denied";
}
