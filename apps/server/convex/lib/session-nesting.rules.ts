import { isClosedSession } from "@codecast/inbox/closedSession";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { findConversationByAnyRef } from "../conversationSessionLookup";

export const MAX_SESSION_NESTING_DEPTH = 2;
export const DEFAULT_TREE_LIVE_LIMIT = 8;
export const DEFAULT_MACHINE_AGENT_MEMORY_BYTES = 2 * 1024 * 1024 * 1024;
export const MIN_MACHINE_LIVE_LIMIT = 2;

export const SESSION_NESTING_DEPTH_LIMIT = "SESSION_NESTING_DEPTH_LIMIT";
export const SESSION_NESTING_TREE_LIMIT = "SESSION_NESTING_TREE_LIMIT";
export const SESSION_NESTING_MACHINE_LIMIT = "SESSION_NESTING_MACHINE_LIMIT";

const SUBTREE_SCAN_LIMIT = 200;
export const SESSION_NESTING_NO_DEVICE = "SESSION_NESTING_NO_DEVICE";
export const SESSION_NESTING_TREE_BUSY = "SESSION_NESTING_TREE_BUSY";
export const SESSION_NESTING_OWNER = "SESSION_NESTING_OWNER";

type NestingNode = {
  _id: Id<"conversations">;
  user_id?: Id<"users">;
  seat_owner_id?: Id<"users">;
  parent_conversation_id?: Id<"conversations">;
  parent_message_uuid?: string;
  status?: string;
  inbox_killed_at?: number;
  inbox_dismissed_at?: number;
  inbox_closed_at?: number;
  owner_device_id?: string;
  subagent_slot?: string;
  cloud_placement?: string;
};

type ReadCtx = { db: Pick<DatabaseReader, "get" | "query"> };

function configuredPositiveInt(name: string): number | null {
  try {
    const raw = process.env[name];
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

export function isNestingChild(
  conv:
    | {
        parent_conversation_id?: Id<"conversations"> | string | null;
        parent_message_uuid?: string | null;
      }
    | null
    | undefined,
): boolean {
  return !!conv?.parent_conversation_id && !conv.parent_message_uuid;
}

export function nestingOwnerOf<T>(row: {
  seat_owner_id?: T;
  user_id?: T;
}): T | undefined {
  return row.seat_owner_id ?? row.user_id;
}

export function isCounted(
  row: Omit<NestingNode, "_id"> | null | undefined,
): boolean {
  return (
    !!row &&
    row.status !== "completed" &&
    row.inbox_killed_at === undefined &&
    !isClosedSession(row) &&
    row.cloud_placement !== "pending" &&
    (isNestingChild(row) || row.inbox_dismissed_at === undefined)
  );
}

export function countedTreeRows(
  db: ReadCtx["db"],
  rootId: Id<"conversations">,
) {
  return db
    .query("conversations")
    .withIndex("by_nesting_live_root", (q) =>
      q.eq("nesting_live_root_id", rootId),
    )
    .collect();
}

export function assertTreeRoom(
  root: NestingNode,
  descendants: Doc<"conversations">[],
  attached: number,
) {
  const limit = configuredTreeLiveLimit();
  if (
    attached > 0 &&
    descendants.length + Number(isCounted(root)) + attached > limit
  ) {
    throw new Error(
      `${SESSION_NESTING_TREE_LIMIT}: Session tree would exceed ${limit} live agents`,
    );
  }
}

export async function resolveSpawnParent(
  ctx: { db: any },
  userId: Id<"users">,
  parentRef: string,
): Promise<{ parent_conversation_id: Id<"conversations">; is_subagent: true }> {
  const parent = await findConversationByAnyRef(ctx, parentRef, userId);
  if (!parent) {
    throw new Error(
      `Parent session "${parentRef}" not found among your sessions`,
    );
  }
  return { parent_conversation_id: parent._id, is_subagent: true };
}

export function configuredTreeLiveLimit(override?: number | null): number {
  const serverLimit = Math.min(
    configuredPositiveInt("SESSION_TREE_LIVE_LIMIT") ?? DEFAULT_TREE_LIVE_LIMIT,
    DEFAULT_TREE_LIVE_LIMIT,
  );
  if (
    typeof override === "number" &&
    Number.isInteger(override) &&
    override > 0
  )
    return Math.min(serverLimit, override);
  return serverLimit;
}

export function machineLiveLimitFromMemory(
  memoryTotalBytes: number | null | undefined,
  configuredOverride?: number | null,
): number | null {
  const envLimit = configuredPositiveInt("SESSION_MACHINE_LIVE_LIMIT");
  let serverLimit: number | null = envLimit;
  if (
    serverLimit === null &&
    typeof memoryTotalBytes === "number" &&
    Number.isFinite(memoryTotalBytes) &&
    memoryTotalBytes > 0
  ) {
    const perAgentBytes = DEFAULT_MACHINE_AGENT_MEMORY_BYTES;
    serverLimit = Math.max(
      MIN_MACHINE_LIVE_LIMIT,
      Math.floor(memoryTotalBytes / perAgentBytes),
    );
  }
  const hasOverride =
    typeof configuredOverride === "number" &&
    Number.isInteger(configuredOverride) &&
    configuredOverride > 0;
  if (serverLimit !== null && hasOverride)
    return Math.min(serverLimit, configuredOverride);
  if (serverLimit !== null) return serverLimit;
  return hasOverride ? configuredOverride : null;
}

export async function sessionTreeLineage<T extends NestingNode>(
  db: Pick<DatabaseReader, "get">,
  conversation: T,
): Promise<{
  depth: number;
  root: Doc<"conversations"> | T;
  ancestors: Doc<"conversations">[];
}> {
  const ancestors: Doc<"conversations">[] = [];
  const seen = new Set<string>([String(conversation._id)]);
  let current: NestingNode = conversation;
  let root: Doc<"conversations"> | T = conversation;
  while (
    isNestingChild(current) &&
    ancestors.length < MAX_SESSION_NESTING_DEPTH
  ) {
    const parentId = current.parent_conversation_id!;
    const key = String(parentId);
    if (seen.has(key)) break;
    seen.add(key);
    const parent = await db.get(parentId);
    if (!parent) break;
    ancestors.push(parent);
    root = parent;
    current = parent;
  }
  return { depth: ancestors.length, root, ancestors };
}

export async function subtreeConversations(
  db: Pick<DatabaseReader, "get" | "query">,
  rootId: Id<"conversations">,
): Promise<Doc<"conversations">[]> {
  const root = await db.get(rootId);
  if (!root) return [];
  const out: Doc<"conversations">[] = [root];
  const seen = new Set<string>([String(root._id)]);
  let frontier: Id<"conversations">[] = [root._id];
  for (
    let level = 0;
    level <= MAX_SESSION_NESTING_DEPTH && frontier.length > 0;
    level++
  ) {
    const nextFrontier: Id<"conversations">[] = [];
    for (const parentId of frontier) {
      const children = await db
        .query("conversations")
        .withIndex("by_parent_conversation_id", (q) =>
          q.eq("parent_conversation_id", parentId),
        )
        .order("desc")
        .take(SUBTREE_SCAN_LIMIT);
      for (const child of children) {
        if (!isNestingChild(child)) continue;
        const key = String(child._id);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(child);
        nextFrontier.push(child._id);
      }
    }
    frontier = nextFrontier;
  }
  return out;
}

async function maxDescendantDepth(
  db: Pick<DatabaseReader, "query">,
  conversationId: Id<"conversations">,
  seen: Set<string>,
  budget: number,
): Promise<number> {
  if (budget <= 0) return 0;
  const children = await db
    .query("conversations")
    .withIndex("by_parent_conversation_id", (q) =>
      q.eq("parent_conversation_id", conversationId),
    )
    .take(SUBTREE_SCAN_LIMIT);
  let deepest = 0;
  for (const child of children) {
    if (!isNestingChild(child)) continue;
    const key = String(child._id);
    if (seen.has(key)) continue;
    seen.add(key);
    const below = await maxDescendantDepth(db, child._id, seen, budget - 1);
    if (below + 1 > deepest) deepest = below + 1;
  }
  return deepest;
}

export async function assertCanLinkChild(
  ctx: ReadCtx,
  parent: NestingNode,
  child?: NestingNode | null,
): Promise<{ depth: number; root: Doc<"conversations"> | NestingNode }> {
  const lineage = await sessionTreeLineage(ctx.db, parent);
  if (child) {
    if (nestingOwnerOf(child) !== nestingOwnerOf(parent)) {
      throw new Error(
        `${SESSION_NESTING_OWNER}: Parent and child have different nesting owners`,
      );
    }
    const childId = String(child._id);
    if (
      String(parent._id) === childId ||
      lineage.ancestors.some((a) => String(a._id) === childId)
    ) {
      throw new Error(
        `${SESSION_NESTING_DEPTH_LIMIT}: Cannot link a session under itself or its descendant`,
      );
    }
  }
  const below = child
    ? await maxDescendantDepth(
        ctx.db,
        child._id,
        new Set([String(parent._id), String(child._id)]),
        MAX_SESSION_NESTING_DEPTH + 1,
      )
    : 0;
  const nextDepth = lineage.depth + 1 + below;
  if (nextDepth > MAX_SESSION_NESTING_DEPTH) {
    throw new Error(
      `${SESSION_NESTING_DEPTH_LIMIT}: Cannot start a child session beyond ${MAX_SESSION_NESTING_DEPTH} nesting levels (parent, child, grandchild)`,
    );
  }
  const rows = await countedTreeRows(ctx.db, lineage.root._id);
  if (!child) {
    assertTreeRoom(lineage.root, rows, 1);
  } else {
    const oldRoot = (await sessionTreeLineage(ctx.db, child)).root;
    const attachedRows =
      oldRoot._id === lineage.root._id
        ? rows
        : await countedTreeRows(ctx.db, oldRoot._id);
    const attached =
      Number(
        isCounted({
          ...child,
          parent_conversation_id: parent._id,
          parent_message_uuid: undefined,
        }) && !rows.some((row) => row._id === child._id),
      ) +
      (oldRoot._id === lineage.root._id
        ? 0
        : attachedRows.filter(
            (row) =>
              row.parent_conversation_id === child._id ||
              attachedRows.some(
                (mid) =>
                  mid._id === row.parent_conversation_id &&
                  mid.parent_conversation_id === child._id,
              ),
          ).length);
    assertTreeRoom(lineage.root, rows, attached);
  }
  return { depth: lineage.depth, root: lineage.root };
}

export async function canNestRunUnder(
  ctx: ReadCtx,
  parent: Id<"conversations"> | null | undefined,
  conv: NestingNode,
  userId: Id<"users">,
): Promise<boolean> {
  if (!parent || String(parent) === String(conv._id)) return false;
  const parentConv = await ctx.db.get(parent);
  if (!parentConv || String(parentConv.user_id) !== String(userId))
    return false;
  return canLinkChild(ctx, parentConv, conv);
}

export async function canLinkChild(
  ctx: ReadCtx,
  parent: NestingNode,
  child?: NestingNode | null,
): Promise<boolean> {
  try {
    await assertCanLinkChild(ctx, parent, child);
    return true;
  } catch {
    return false;
  }
}

export async function assertMachineRoom(
  ctx: ReadCtx,
  device: string,
  exclude?: Id<"conversations">,
  promoting = false,
) {
  const resources = await ctx.db
    .query("machine_resources")
    .withIndex("by_device_received", (q) => q.eq("device_id", device))
    .order("desc")
    .first();
  const limit =
    machineLiveLimitFromMemory(resources?.snapshot?.sample?.memoryTotal) ??
    MIN_MACHINE_LIVE_LIMIT;
  const deviceRows = ctx.db
    .query("conversations")
    .withIndex("by_live_device", (q) => q.eq("live_device_id", device));
  const activeRows = promoting
    ? deviceRows.filter((q) => q.neq(q.field("subagent_slot"), "queued"))
    : deviceRows;
  const rows = await activeRows.take(limit + Number(exclude !== undefined));
  if (rows.filter((row) => row._id !== exclude).length >= limit) {
    throw new Error(
      `${SESSION_NESTING_MACHINE_LIMIT}: Machine has reached its limit of ${limit} live agents`,
    );
  }
}

export function inheritedChildPrivacy(
  parent:
    | {
        user_id?: Id<"users">;
        seat_owner_id?: Id<"users">;
        team_id?: Id<"teams">;
        is_private?: boolean;
        auto_shared?: boolean;
        team_visibility?: "summary" | "full" | "private";
      }
    | null
    | undefined,
  ownerId: Id<"users">,
): {
  team_id: Id<"teams"> | undefined;
  is_private: boolean;
  auto_shared: true | undefined;
  team_visibility?: "summary" | "full" | "private";
} | null {
  if (!parent || nestingOwnerOf(parent) !== ownerId) return null;
  const isPrivate = parent.is_private !== false || !parent.team_id;
  return {
    team_id: parent.team_id,
    is_private: isPrivate,
    auto_shared: !isPrivate && parent.auto_shared ? true : undefined,
    ...(parent.team_visibility
      ? { team_visibility: parent.team_visibility }
      : {}),
  };
}

type AccessNode = Pick<
  NestingNode,
  "user_id" | "seat_owner_id" | "parent_conversation_id" | "parent_message_uuid"
> & {
  _id?: Id<"conversations">;
  team_id?: Id<"teams">;
  team_visibility?: string;
};

export function inheritsThrough(node: AccessNode, parent: AccessNode) {
  return (
    isNestingChild(node) &&
    node.team_visibility !== "private" &&
    nestingOwnerOf(node) === nestingOwnerOf(parent) &&
    node.team_id === parent.team_id
  );
}

export async function inheritedAncestorAccess<T extends string>(
  db: Pick<DatabaseReader, "get">,
  conversation: AccessNode,
  evaluateDirect: (ancestor: Doc<"conversations">) => Promise<T>,
  denied: T,
  choose: (left: T, right: T) => T = (left, right) =>
    left === denied ? right : left,
): Promise<T> {
  let node = conversation;
  let result = denied;
  for (let hop = 0; hop < MAX_SESSION_NESTING_DEPTH; hop++) {
    if (
      !isNestingChild(node) ||
      !node.parent_conversation_id ||
      node.team_visibility === "private"
    )
      break;
    const parent = await db.get(node.parent_conversation_id);
    if (!parent || !inheritsThrough(node, parent)) break;
    result = choose(result, await evaluateDirect(parent));
    node = parent;
  }
  return result;
}
