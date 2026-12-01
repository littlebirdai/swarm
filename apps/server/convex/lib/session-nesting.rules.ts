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
const MACHINE_SCAN_LIMIT = 500;

type NestingNode = {
  _id: Id<"conversations">;
  user_id?: Id<"users">;
  parent_conversation_id?: Id<"conversations">;
  parent_message_uuid?: string;
  status?: string;
  inbox_killed_at?: number;
  inbox_dismissed_at?: number;
  inbox_closed_at?: number;
  owner_device_id?: string;
  subagent_slot?: string;
  subagent_slot_device?: string;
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

export function isLiveNestedAgent(
  conv:
    | Pick<
        NestingNode,
        | "status"
        | "inbox_killed_at"
        | "inbox_dismissed_at"
        | "inbox_closed_at"
        | "subagent_slot"
        | "parent_conversation_id"
        | "parent_message_uuid"
      >
    | null
    | undefined,
): boolean {
  if (!conv) return false;
  if (
    conv.status === "completed" ||
    conv.inbox_killed_at ||
    conv.inbox_closed_at ||
    conv.subagent_slot === "queued"
  ) {
    return false;
  }
  if (!isNestingChild(conv) && conv.inbox_dismissed_at) return false;
  return true;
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
  const serverLimit =
    configuredPositiveInt("SESSION_TREE_LIVE_LIMIT") ?? DEFAULT_TREE_LIVE_LIMIT;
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
    const perAgentBytes =
      configuredPositiveInt("SESSION_MACHINE_AGENT_MEMORY_BYTES") ??
      DEFAULT_MACHINE_AGENT_MEMORY_BYTES;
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
    ancestors.length <= MAX_SESSION_NESTING_DEPTH + 1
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
  if (child && isLiveNestedAgent(child)) {
    const parentTree = await subtreeConversations(ctx.db, lineage.root._id);
    const parentTreeIds = new Set(parentTree.map((n) => String(n._id)));
    if (!parentTreeIds.has(String(child._id))) {
      const childTree = await subtreeConversations(ctx.db, child._id);
      const addedLive = childTree.filter(
        (n) => !parentTreeIds.has(String(n._id)) && isLiveNestedAgent(n),
      ).length;
      const liveInParent = parentTree.filter(isLiveNestedAgent).length;
      const treeLimit = configuredTreeLiveLimit();
      if (liveInParent + addedLive > treeLimit) {
        throw new Error(
          `${SESSION_NESTING_TREE_LIMIT}: Cannot link child subtree: session tree would have ${liveInParent + addedLive} live agents (limit ${treeLimit})`,
        );
      }
    }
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

async function machineMemoryTotalBytes(
  ctx: ReadCtx,
  userId: Id<"users">,
  deviceId: string,
): Promise<number | null> {
  const row = await ctx.db
    .query("machine_resources")
    .withIndex("by_user_device", (q) =>
      q.eq("user_id", userId).eq("device_id", deviceId),
    )
    .first();
  const total = row?.snapshot?.sample?.memoryTotal;
  return typeof total === "number" && Number.isFinite(total) && total > 0
    ? total
    : null;
}

async function liveAgentsOnMachine(
  ctx: ReadCtx,
  userId: Id<"users">,
  deviceId: string,
): Promise<number> {
  const rows = await ctx.db
    .query("conversations")
    .withIndex("by_user_status_updated", (q) =>
      q.eq("user_id", userId).eq("status", "active"),
    )
    .order("desc")
    .take(MACHINE_SCAN_LIMIT);
  let count = 0;
  for (const row of rows) {
    if (!isLiveNestedAgent(row)) continue;
    const rowDevice = row.owner_device_id ?? row.subagent_slot_device;
    if (rowDevice === deviceId) count++;
  }
  return count;
}

export function inheritedChildPrivacy(
  parent:
    | {
        user_id?: Id<"users">;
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
  if (!parent || parent.user_id?.toString() !== ownerId.toString()) return null;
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

export async function inheritedAncestorAccess<T extends string>(
  db: Pick<DatabaseReader, "get">,
  conversation: {
    _id?: Id<"conversations">;
    user_id?: Id<"users">;
    team_id?: Id<"teams">;
    team_visibility?: string;
    parent_conversation_id?: Id<"conversations">;
    parent_message_uuid?: string;
  },
  evaluateDirect: (ancestor: Doc<"conversations">) => Promise<T>,
  denied: T,
  cap?: (access: T) => T,
): Promise<T> {
  if (!isNestingChild(conversation)) return denied;
  const seen = new Set<string>(
    conversation._id ? [String(conversation._id)] : [],
  );
  let current: {
    user_id?: Id<"users">;
    team_id?: Id<"teams">;
    team_visibility?: string;
    parent_conversation_id?: Id<"conversations">;
    parent_message_uuid?: string;
  } = conversation;
  let parentId: Id<"conversations"> | undefined =
    conversation.parent_conversation_id;
  for (let hop = 0; hop < MAX_SESSION_NESTING_DEPTH && parentId; hop++) {
    if (current.team_visibility === "private") return denied;
    const key = String(parentId);
    if (seen.has(key)) break;
    seen.add(key);
    const parent = await db.get(parentId);
    if (!parent) break;
    if (
      !current.user_id ||
      String(current.user_id) !== String(parent.user_id)
    ) {
      return denied;
    }
    if (
      current.team_id &&
      parent.team_id &&
      String(current.team_id) !== String(parent.team_id)
    ) {
      return denied;
    }
    const access = await evaluateDirect(parent);
    if (access !== denied) return cap ? cap(access) : access;
    current = parent;
    parentId = isNestingChild(parent)
      ? parent.parent_conversation_id
      : undefined;
  }
  return denied;
}

export async function assertCanSpawnChild(
  ctx: ReadCtx,
  parent: NestingNode,
  opts: {
    userId: Id<"users">;
    deviceId?: string | null;
    treeLimitOverride?: number | null;
    machineLimitOverride?: number | null;
  },
): Promise<{ root: Doc<"conversations"> | NestingNode }> {
  const { root } = await assertCanLinkChild(ctx, parent, null);
  const treeLimit = configuredTreeLiveLimit(opts.treeLimitOverride);
  const treeNodes = await subtreeConversations(ctx.db, root._id);
  const liveInTree = treeNodes.filter(isLiveNestedAgent).length;
  if (liveInTree >= treeLimit) {
    throw new Error(
      `${SESSION_NESTING_TREE_LIMIT}: Cannot start a child session: session tree already has ${liveInTree} live agents (limit ${treeLimit})`,
    );
  }
  const deviceId = opts.deviceId ?? parent.owner_device_id ?? null;
  if (!deviceId) return { root };
  const memoryBytes = await machineMemoryTotalBytes(ctx, opts.userId, deviceId);
  const machineLimit = machineLiveLimitFromMemory(
    memoryBytes,
    opts.machineLimitOverride,
  );
  if (machineLimit === null) return { root };
  const liveOnMachine = await liveAgentsOnMachine(ctx, opts.userId, deviceId);
  if (liveOnMachine >= machineLimit) {
    throw new Error(
      `${SESSION_NESTING_MACHINE_LIMIT}: Cannot start a child session: machine already has ${liveOnMachine} live agents (limit ${machineLimit})`,
    );
  }
  return { root };
}

export async function canPromoteQueuedSubagent(
  ctx: ReadCtx,
  doc: NestingNode,
): Promise<boolean> {
  if (!doc.parent_conversation_id || !doc.user_id) return true;
  const parent = await ctx.db.get(doc.parent_conversation_id);
  if (!parent) return true;
  try {
    await assertCanSpawnChild(ctx, parent, {
      userId: doc.user_id,
      deviceId: doc.owner_device_id ?? doc.subagent_slot_device ?? null,
    });
    return true;
  } catch {
    return false;
  }
}
