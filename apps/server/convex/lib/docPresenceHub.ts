import type { Id } from "../_generated/dataModel";
import { checkConversationAccess } from "../privacy";
import { canAccessDoc } from "./access";

type Ctx = { db: any };

export const DOC_HUB_PREFIX = "doc:";
export const COMMENT_HUB_PREFIX = "comment:";
export const DOC_HUB_SIGNALS = ["presence", "draft_cursor"] as const;
export const COMMENT_HUB_SIGNALS = ["presence", "draft_preview"] as const;

export type PresenceHubTier = "member" | "shared";

export type PresenceHub = {
  hub: string;
  tier: PresenceHubTier;
  conversationId?: Id<"conversations">;
  publish: ReadonlyArray<
    (typeof DOC_HUB_SIGNALS)[number] | (typeof COMMENT_HUB_SIGNALS)[number]
  >;
};

const ANCHOR_KEY = /^[a-z0-9]{1,13}$/;

export function commentAnchorKey(anchor: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < anchor.length; i++)
    hash = Math.imul(hash ^ anchor.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(36);
}

function tierOf(
  access: Awaited<ReturnType<typeof checkConversationAccess>>,
): PresenceHubTier | null {
  if (access === "owner" || access === "team") return "member";
  if (access === "shared") return "shared";
  return null;
}

async function docHub(
  ctx: Ctx,
  userId: Id<"users">,
  raw: string,
): Promise<PresenceHub | null> {
  const id = ctx.db.normalizeId("docs", raw);
  const doc = id ? await ctx.db.get(id) : null;
  if (!doc || !(await canAccessDoc(ctx, userId, doc))) return null;
  return {
    hub: `${DOC_HUB_PREFIX}${doc._id}`,
    tier: "member",
    publish: DOC_HUB_SIGNALS,
  };
}

async function commentHub(
  ctx: Ctx,
  userId: Id<"users">,
  conversationRaw: string,
  anchorKey: string | undefined,
): Promise<PresenceHub | null> {
  if (anchorKey !== undefined && !ANCHOR_KEY.test(anchorKey)) return null;
  const id = ctx.db.normalizeId("conversations", conversationRaw);
  const conversation = id ? await ctx.db.get(id) : null;
  if (!conversation) return null;
  const tier = tierOf(await checkConversationAccess(ctx, userId, conversation));
  if (!tier) return null;
  return {
    hub: anchorKey
      ? `${COMMENT_HUB_PREFIX}${conversation._id}:${anchorKey}`
      : `${COMMENT_HUB_PREFIX}${conversation._id}`,
    tier,
    conversationId: conversation._id,
    publish: COMMENT_HUB_SIGNALS,
  };
}

export async function presenceHubForDocId(
  ctx: Ctx,
  userId: Id<"users">,
  docId: string,
): Promise<PresenceHub | null> {
  if (docId.startsWith(COMMENT_HUB_PREFIX)) {
    const rest = docId.slice(COMMENT_HUB_PREFIX.length);
    const split = rest.indexOf(":");
    const conversation = split < 0 ? rest : rest.slice(0, split);
    const anchor = split < 0 ? "" : rest.slice(split + 1);
    return commentHub(
      ctx,
      userId,
      conversation,
      anchor ? commentAnchorKey(anchor) : undefined,
    );
  }
  return docHub(ctx, userId, docId);
}

export async function presenceHubForHubId(
  ctx: Ctx,
  userId: Id<"users">,
  hubId: string,
): Promise<PresenceHub | null> {
  if (hubId.startsWith(DOC_HUB_PREFIX))
    return docHub(ctx, userId, hubId.slice(DOC_HUB_PREFIX.length));
  if (!hubId.startsWith(COMMENT_HUB_PREFIX)) return null;
  const [conversation, anchorKey, extra] = hubId
    .slice(COMMENT_HUB_PREFIX.length)
    .split(":");
  if (extra !== undefined) return null;
  return commentHub(ctx, userId, conversation, anchorKey);
}

export function isPresenceHubId(hubId: string): boolean {
  return (
    hubId.startsWith(DOC_HUB_PREFIX) || hubId.startsWith(COMMENT_HUB_PREFIX)
  );
}
