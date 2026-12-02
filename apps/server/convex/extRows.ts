import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { mutation, query } from "./functions";
import {
  accessStampFor,
  authorizedFor,
  computeWorkspaceKeyDb,
  heldKeysFor,
  parseWorkspaceKey,
  resolveWorkspaceKey,
} from "./lib/accessKeys";
import { canAccessConversation } from "./lib/access";
import { grantRowFor, grantStateOf } from "./lib/extGrantRows";
import { authorizeExtensionCall } from "@codecast/mods/ext-grants";
import {
  extCollectionCapability,
  extKeyOf,
  extKeySlotFor,
  projectExtRowKeys,
  validateExtCollection,
  validateExtRowFields,
  type ExtCollectionDecl,
} from "@codecast/mods/ext-collections";
import type { Doc, Id } from "./_generated/dataModel";
import { wireBytes } from "./lib/convex-wire.bytes";
import { SNAPSHOT_MAX_BYTES } from "./lib/scope-snapshot.budget";
import { headFor } from "./lib/sync-head.state";

const LIST_LIMIT = 200;
const TITLE_MAX = 500;
const STATUS_MAX = 64;
const BODY_MAX = 64 * 1024;

type Ctx = { db: any };
type Mode = "read" | "write";

async function requireUser(ctx: any): Promise<Id<"users">> {
  const userId = await getAuthUserId(ctx);
  if (!userId) throw new Error("Not authenticated");
  return userId;
}

export async function authorizeExtCollection(
  ctx: Ctx,
  userId: Id<"users">,
  args: { workspace: string; extension_id: string; collection: string },
  mode: Mode,
  held?: ReadonlySet<string>,
): Promise<ExtCollectionDecl> {
  const keys = held ?? (await heldKeysFor(ctx, userId));
  const grantRow = await grantRowFor(ctx, args.workspace, args.extension_id);
  const capability = extCollectionCapability(mode, args.collection);
  const decision = authorizeExtensionCall({
    grant: grantStateOf(grantRow, args.extension_id, args.workspace),
    capability,
    callerHasWorkspaceAccess: keys.has(args.workspace),
  });
  if (!decision.allowed) throw new Error(decision.message);
  const declared = (grantRow?.collections ?? []).find(
    (c: any) => c?.name === args.collection,
  );
  const parsed = declared ? validateExtCollection(declared) : null;
  if (!parsed?.ok)
    throw new Error(
      `${args.extension_id} declares no collection "${args.collection}"`,
    );
  return parsed.collection;
}

function checkText(title: string, status?: string, body?: string): string {
  const trimmed = title.trim();
  if (!trimmed) throw new Error("A row needs a title");
  if (trimmed.length > TITLE_MAX)
    throw new Error(`A title is at most ${TITLE_MAX} characters`);
  if (status !== undefined && status.length > STATUS_MAX)
    throw new Error(`A status is at most ${STATUS_MAX} characters`);
  if (body !== undefined && body.length > BODY_MAX)
    throw new Error(`A body is at most ${BODY_MAX} characters`);
  return trimmed;
}

async function homeFor(
  ctx: Ctx,
  userId: Id<"users">,
  collection: ExtCollectionDecl,
  workspace: string,
  held: ReadonlySet<string>,
  args: { project_id?: Id<"projects">; conversation_id?: Id<"conversations"> },
): Promise<{
  project_id?: Id<"projects">;
  conversation_id?: Id<"conversations">;
}> {
  if (collection.home === "workspace") {
    if (args.project_id || args.conversation_id)
      throw new Error(`${collection.name} rows live in the workspace`);
    return {};
  }
  if (collection.home === "project") {
    if (!args.project_id || args.conversation_id)
      throw new Error(`${collection.name} rows need a project`);
    const project = await ctx.db.get(args.project_id);
    if (
      !project ||
      (await resolveWorkspaceKey(ctx, project)) !== workspace ||
      !authorizedFor(
        await accessStampFor(ctx, "projects", project),
        String(userId),
        held,
      )
    )
      throw new Error("That project is not in this workspace");
    return { project_id: args.project_id };
  }
  if (!args.conversation_id || args.project_id)
    throw new Error(`${collection.name} rows need a conversation`);
  const conversation = await ctx.db.get(args.conversation_id);
  if (
    !conversation ||
    !(await canAccessConversation(ctx, userId, conversation))
  )
    throw new Error("That conversation is not one you can read");
  const conversationWorkspace = await computeWorkspaceKeyDb(ctx, {
    user_id: conversation.user_id,
    conversation_id: conversation._id,
  });
  if (conversationWorkspace !== workspace)
    throw new Error("Forbidden: that conversation is not in this workspace");
  return { conversation_id: args.conversation_id };
}

function teamIdOf(ctx: Ctx, workspace: string): Id<"teams"> | undefined {
  const ws = parseWorkspaceKey(workspace);
  if (ws?.type !== "team") return undefined;
  return ctx.db.normalizeId("teams", ws.teamId) ?? undefined;
}

const KEY_FIELDS = ["k1", "k2", "k3", "k4"] as const;
const KEY_INDEX = {
  k1: "by_workspace_ext_k1",
  k2: "by_workspace_ext_k2",
  k3: "by_workspace_ext_k3",
  k4: "by_workspace_ext_k4",
} as const;

function keyPatch(
  collection: ExtCollectionDecl,
  fields: Record<string, unknown>,
) {
  const keys = projectExtRowKeys(collection, fields);
  return Object.fromEntries(KEY_FIELDS.map((k) => [k, keys[k]]));
}

function cleanFields(fields: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== null),
  );
}

export const createRow = mutation({
  args: {
    workspace: v.string(),
    extension_id: v.string(),
    collection: v.string(),
    title: v.string(),
    status: v.optional(v.string()),
    fields: v.any(),
    body: v.optional(v.string()),
    project_id: v.optional(v.id("projects")),
    conversation_id: v.optional(v.id("conversations")),
  },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    const held = await heldKeysFor(ctx, userId);
    const collection = await authorizeExtCollection(
      ctx,
      userId,
      args,
      "write",
      held,
    );
    const title = checkText(args.title, args.status, args.body);
    const valid = validateExtRowFields(collection, args.fields ?? {});
    if (!valid.ok) throw new Error(valid.error);
    const fields = cleanFields(valid.fields);
    const home = await homeFor(
      ctx,
      userId,
      collection,
      args.workspace,
      held,
      args,
    );
    const last = await ctx.db
      .query("ext_rows")
      .withIndex("by_workspace_prefix_number", (q) =>
        q.eq("workspace", args.workspace).eq("prefix", collection.prefix),
      )
      .order("desc")
      .first();
    const number = (last?.number ?? 0) + 1;
    const now = Date.now();
    const team_id = teamIdOf(ctx, args.workspace);
    const keys = projectExtRowKeys(collection, fields);
    const id = await ctx.db.insert("ext_rows", {
      extension_id: args.extension_id,
      collection: collection.name,
      workspace: args.workspace,
      ...(team_id ? { team_id } : {}),
      user_id: userId,
      ...home,
      prefix: collection.prefix,
      number,
      short_id: `${collection.prefix}-${number}`,
      title,
      ...(args.status !== undefined ? { status: args.status } : {}),
      ...keys,
      fields,
      ...(args.body !== undefined ? { body: args.body } : {}),
      created_at: now,
      updated_at: now,
    });
    return { id, short_id: `${collection.prefix}-${number}` };
  },
});

async function rowForWrite(
  ctx: any,
  userId: Id<"users">,
  id: Id<"ext_rows">,
): Promise<{ row: Doc<"ext_rows">; collection: ExtCollectionDecl }> {
  const row = await ctx.db.get(id);
  const held = await heldKeysFor(ctx, userId);
  if (!row || !held.has(row.workspace)) throw new Error("Row not found");
  const collection = await authorizeExtCollection(
    ctx,
    userId,
    row,
    "write",
    held,
  );
  return { row, collection };
}

export const updateRow = mutation({
  args: {
    id: v.id("ext_rows"),
    title: v.optional(v.string()),
    status: v.optional(v.string()),
    fields: v.optional(v.any()),
    body: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    const { row, collection } = await rowForWrite(ctx, userId, args.id);
    const patch: Record<string, unknown> = { updated_at: Date.now() };
    if (args.title !== undefined)
      patch.title = checkText(args.title, args.status, args.body);
    else checkText(row.title, args.status, args.body);
    if (args.status !== undefined) patch.status = args.status;
    if (args.body !== undefined) patch.body = args.body;
    if (args.fields !== undefined) {
      const valid = validateExtRowFields(collection, args.fields);
      if (!valid.ok) throw new Error(valid.error);
      const fields = cleanFields({ ...(row.fields ?? {}), ...valid.fields });
      patch.fields = fields;
      Object.assign(patch, keyPatch(collection, fields));
    }
    await ctx.db.patch(row._id, patch);
    return { id: row._id, short_id: row.short_id };
  },
});

export const archiveRow = mutation({
  args: { id: v.id("ext_rows"), archived: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    const { row } = await rowForWrite(ctx, userId, args.id);
    await ctx.db.patch(row._id, {
      archived: args.archived ?? true,
      updated_at: Date.now(),
    });
    return { id: row._id, short_id: row.short_id };
  },
});

export const deleteRow = mutation({
  args: { id: v.id("ext_rows") },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    const { row } = await rowForWrite(ctx, userId, args.id);
    await ctx.db.delete(row._id);
    return { id: row._id };
  },
});

async function readable(
  ctx: Ctx,
  userId: Id<"users">,
  row: Doc<"ext_rows"> | null,
  held: ReadonlySet<string>,
): Promise<boolean> {
  if (!row) return false;
  try {
    await authorizeExtCollection(ctx, userId, row, "read", held);
    return true;
  } catch {
    return false;
  }
}

export const getRow = query({
  args: { id: v.id("ext_rows") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const row = await ctx.db.get(args.id);
    const held = await heldKeysFor(ctx, userId);
    if (!row || !held.has(row.workspace)) return null;
    await authorizeExtCollection(ctx, userId, row, "read", held);
    return row;
  },
});

export const listRows = query({
  args: {
    workspace: v.string(),
    extension_id: v.string(),
    collection: v.string(),
    where: v.optional(v.object({ field: v.string(), value: v.any() })),
    include_archived: v.optional(v.boolean()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    const collection = await authorizeExtCollection(ctx, userId, args, "read");
    const requested =
      typeof args.limit === "number" && Number.isFinite(args.limit)
        ? Math.floor(args.limit)
        : LIST_LIMIT;
    const limit = Math.min(Math.max(requested, 1), LIST_LIMIT);
    const base = (q: any) =>
      q
        .eq("workspace", args.workspace)
        .eq("extension_id", args.extension_id)
        .eq("collection", collection.name);
    const live = (q: any) => q.neq(q.field("archived"), true);
    if (!args.where) {
      const listed = ctx.db
        .query("ext_rows")
        .withIndex("by_workspace_ext_collection", base)
        .order("desc");
      return await (args.include_archived ? listed : listed.filter(live)).take(
        limit,
      );
    }
    const slot = extKeySlotFor(collection, args.where.field);
    if (!slot)
      throw new Error(
        `${collection.name} has no indexed field "${args.where.field}"`,
      );
    const value = extKeyOf(args.where.value);
    if (value === undefined)
      throw new Error(`${args.where.field} needs a value`);
    const keyed = ctx.db
      .query("ext_rows")
      .withIndex(KEY_INDEX[slot], (q: any) => base(q).eq(slot, value));
    return await (args.include_archived ? keyed : keyed.filter(live)).take(
      limit,
    );
  },
});

export const byIds = query({
  args: { ids: v.array(v.string()) },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    const held = await heldKeysFor(ctx, userId);
    const out: Doc<"ext_rows">[] = [];
    for (const raw of args.ids.slice(0, LIST_LIMIT)) {
      const id = ctx.db.normalizeId("ext_rows", raw);
      const row = id ? await ctx.db.get(id) : null;
      if (row && (await readable(ctx, userId, row, held))) out.push(row);
    }
    return out;
  },
});

const SNAPSHOT_LIMIT = 100;
const SNAPSHOT_SCAN = SNAPSHOT_LIMIT * 4;

function snapshotScopeKey(workspace: string): string | null {
  const ws = parseWorkspaceKey(workspace);
  if (!ws) return null;
  return ws.type === "team" ? `dir:${ws.teamId}` : `user:${ws.userId}`;
}

function validSnapshotCursor(
  value: unknown,
): value is { c: number; s: string[] } {
  if (!value || typeof value !== "object") return false;
  const { c, s } = value as { c: unknown; s: unknown };
  return (
    typeof c === "number" &&
    Number.isFinite(c) &&
    Array.isArray(s) &&
    s.length <= SNAPSHOT_SCAN &&
    s.every((id) => typeof id === "string" && id.length <= 64)
  );
}

export const scopeSnapshot = query({
  args: {
    workspace: v.string(),
    after: v.optional(v.any()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    const scopeKey = snapshotScopeKey(args.workspace);
    if (!userId || !scopeKey)
      return { rows: [], next: null, done: true, denied: true };
    const held = await heldKeysFor(ctx, userId);
    if (!held.has(args.workspace))
      return { rows: [], next: null, done: true, denied: true };
    if (args.after != null && !validSnapshotCursor(args.after))
      return { rows: [], next: null, done: true, denied: true };
    const cursor = args.after ?? null;
    const requested =
      typeof args.limit === "number" && Number.isFinite(args.limit)
        ? Math.floor(args.limit)
        : SNAPSHOT_LIMIT;
    const limit = Math.min(Math.max(requested, 1), SNAPSHOT_LIMIT);
    const anchor =
      cursor === null
        ? ((await headFor(ctx.db, scopeKey))?.position ?? 0)
        : undefined;
    const rows: Doc<"ext_rows">[] = [];
    let next: { c: number; s: string[] } | null = cursor;
    let scanned = 0;
    const source = ctx.db
      .query("ext_rows")
      .withIndex("by_workspace", (q) => {
        const range = q.eq("workspace", args.workspace);
        return cursor ? range.gte("_creationTime", cursor.c) : range;
      })
      .order("asc");
    for await (const row of source) {
      if (
        cursor &&
        row._creationTime === cursor.c &&
        cursor.s.includes(row._id)
      )
        continue;
      if (rows.length >= limit || scanned >= SNAPSHOT_SCAN)
        return {
          rows,
          next,
          done: false,
          ...(anchor !== undefined ? { snapshotPosition: anchor } : {}),
        };
      scanned++;
      const stepped = {
        c: row._creationTime,
        s:
          next && next.c === row._creationTime
            ? [...next.s, String(row._id)]
            : [String(row._id)],
      };
      if (
        row.workspace === args.workspace &&
        (await readable(ctx, userId, row, held))
      ) {
        if (
          rows.length &&
          wireBytes({ rows: [...rows, row] }) > SNAPSHOT_MAX_BYTES
        )
          return {
            rows,
            next,
            done: false,
            ...(anchor !== undefined ? { snapshotPosition: anchor } : {}),
          };
        rows.push(row);
      }
      next = stepped;
    }
    return {
      rows,
      next: null,
      done: true,
      ...(anchor !== undefined ? { snapshotPosition: anchor } : {}),
    };
  },
});
