import { MOD_STATE_COLLECTION } from "./lib/modStateRows";
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { mutation, query } from "./functions";
import { heldKeysFor, parseWorkspaceKey } from "./lib/accessKeys";
import { extKeyOf, extKeySlotFor } from "@codecast/mods/ext-collections";
import { OBJECT_SHORT_ID_RE } from "@codecast/mods/mods";
import { verifyApiToken } from "./apiTokens";
import {
  KEY_INDEX,
  authorizeExtCollection,
  insertRow,
  patchRow,
  readable,
  readableIn,
  requireUser,
  rowForWrite,
} from "./lib/ext-row-store.state";
import {
  CLI_LIST_MAX,
  OBJECTS_PER_WORKSPACE,
  createObject,
  grantObjectKind,
  kindFor,
  kindsIn,
  objectByShortId,
  updateObject,
} from "./lib/ext-objects.state";
import type { ModObjectKind } from "@codecast/mods/mods";
import type { Doc, Id } from "./_generated/dataModel";
import { wireBytes } from "./lib/convex-wire.bytes";
import { SNAPSHOT_MAX_BYTES } from "./lib/scope-snapshot.budget";
import { headFor } from "./lib/sync-head.state";

const LIST_LIMIT = 200;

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
    return await insertRow(ctx, userId, held, args);
  },
});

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
    return await patchRow(ctx, row, collection, {
      title: args.title,
      status: args.status,
      fields: args.fields,
      body: args.body,
    });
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
const EMPTY_PAGE_BYTES = wireBytes({ rows: [] });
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
    const access = new Map<string, boolean>();
    let pageBytes = EMPTY_PAGE_BYTES;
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
        (await readableIn(ctx, userId, held, access, row))
      ) {
        const grown = pageBytes + wireBytes(row) + (rows.length > 0 ? 1 : 0);
        if (rows.length && grown > SNAPSHOT_MAX_BYTES)
          return {
            rows,
            next,
            done: false,
            ...(anchor !== undefined ? { snapshotPosition: anchor } : {}),
          };
        rows.push(row);
        pageBytes = grown;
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

const notModState = (q: any) =>
  q.neq(q.field("collection"), MOD_STATE_COLLECTION);

export const webList = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    const held = await heldKeysFor(ctx, userId);
    const cache = new Map<string, boolean>();
    const out: Omit<Doc<"ext_rows">, "body">[] = [];
    for (const key of held) {
      const rows = await ctx.db
        .query("ext_rows")
        .withIndex("by_workspace_updated", (q) => q.eq("workspace", key))
        .order("desc")
        .filter(notModState)
        .take(OBJECTS_PER_WORKSPACE);
      for (const row of rows)
        if (
          !row.archived &&
          (await readableIn(ctx, userId, held, cache, row))
        ) {
          const { body: _body, ...listed } = row;
          out.push(listed);
        }
    }
    return out;
  },
});

const objectPatchArgs = {
  title: v.optional(v.string()),
  status: v.optional(v.string()),
  fields: v.optional(v.any()),
  body: v.optional(v.string()),
  archived: v.optional(v.boolean()),
};

const objectCreateArgs = {
  prefix: v.string(),
  title: v.string(),
  status: v.optional(v.string()),
  fields: v.optional(v.any()),
  body: v.optional(v.string()),
};

export const webCreate = mutation({
  args: {
    ...objectCreateArgs,
    workspace: v.string(),
    client_key: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    return await createObject(ctx, userId, args);
  },
});

export const webUpdate = mutation({
  args: { id: v.id("ext_rows"), ...objectPatchArgs },
  handler: async (ctx, { id, ...patch }) => {
    const userId = await requireUser(ctx);
    return await updateObject(ctx, userId, id, patch);
  },
});

export const webGrantKind = mutation({
  args: { workspace: v.string(), prefix: v.string() },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    return await grantObjectKind(ctx, userId, args);
  },
});

async function tokenUser(
  ctx: any,
  apiToken: string,
): Promise<Id<"users"> | null> {
  const result = await verifyApiToken(ctx, apiToken);
  return result ? (result.userId as Id<"users">) : null;
}

async function answer<T>(
  run: () => Promise<T>,
): Promise<T | { error: string }> {
  try {
    return await run();
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function cliWorkspace(args: { team_id?: Id<"teams"> }): string | undefined {
  return args.team_id ? `team:${String(args.team_id)}` : undefined;
}

export const cliCreate = mutation({
  args: {
    api_token: v.string(),
    ...objectCreateArgs,
    team_id: v.optional(v.id("teams")),
  },
  handler: async (ctx, { api_token, team_id, ...args }) => {
    const userId = await tokenUser(ctx, api_token);
    if (!userId) return { error: "Unauthorized" };
    return await answer(() =>
      createObject(ctx, userId, {
        ...args,
        workspace: cliWorkspace({ team_id }),
      }),
    );
  },
});

export const cliUpdate = mutation({
  args: { api_token: v.string(), short_id: v.string(), ...objectPatchArgs },
  handler: async (ctx, { api_token, short_id, ...patch }) => {
    const userId = await tokenUser(ctx, api_token);
    if (!userId) return { error: "Unauthorized" };
    const row = await objectByShortId(ctx, userId, short_id);
    if (!row) return { error: `no object ${short_id} you can read` };
    return await answer(() => updateObject(ctx, userId, row._id, patch));
  },
});

export const cliGrant = mutation({
  args: {
    api_token: v.string(),
    prefix: v.string(),
    team_id: v.optional(v.id("teams")),
  },
  handler: async (ctx, args) => {
    const userId = await tokenUser(ctx, args.api_token);
    if (!userId) return { error: "Unauthorized" };
    return await answer(() =>
      grantObjectKind(ctx, userId, {
        prefix: args.prefix,
        workspace: cliWorkspace(args),
      }),
    );
  },
});

export const cliGet = query({
  args: { api_token: v.string(), short_id: v.string() },
  handler: async (ctx, args) => {
    const userId = await tokenUser(ctx, args.api_token);
    if (!userId) return { error: "Unauthorized" };
    if (!OBJECT_SHORT_ID_RE.test(args.short_id.toLowerCase()))
      return {
        error: `"${args.short_id}" is not an object id (<prefix>-<number>)`,
      };
    const row = await objectByShortId(ctx, userId, args.short_id);
    if (!row) return { error: `no object ${args.short_id} you can read` };
    const declared = await kindFor(
      ctx,
      row.workspace,
      row.prefix,
      row.extension_id,
    );
    return { object: row, kind: declared?.kind ?? null };
  },
});

export const cliList = query({
  args: {
    api_token: v.string(),
    prefix: v.optional(v.string()),
    status: v.optional(v.string()),
    limit: v.optional(v.number()),
    team_id: v.optional(v.id("teams")),
    personal: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = await tokenUser(ctx, args.api_token);
    if (!userId) return { error: "Unauthorized" };
    const held = await heldKeysFor(ctx, userId);
    const keys = args.team_id
      ? [`team:${String(args.team_id)}`].filter((k) => held.has(k))
      : args.personal
        ? [`user:${String(userId)}`]
        : [...held];
    const prefix = args.prefix?.toLowerCase();
    const cache = new Map<string, boolean>();
    const out: Doc<"ext_rows">[] = [];
    for (const key of keys) {
      const listed = prefix
        ? ctx.db
            .query("ext_rows")
            .withIndex("by_workspace_prefix_number", (q) =>
              q.eq("workspace", key).eq("prefix", prefix),
            )
            .order("desc")
        : ctx.db
            .query("ext_rows")
            .withIndex("by_workspace_updated", (q) => q.eq("workspace", key))
            .order("desc");
      for (const row of await listed.filter(notModState).take(CLI_LIST_MAX))
        if (
          !row.archived &&
          (!args.status || row.status === args.status) &&
          (await readableIn(ctx, userId, held, cache, row))
        )
          out.push(row);
    }
    out.sort((a, b) => b.updated_at - a.updated_at);
    const kinds: Record<string, ModObjectKind> = {};
    for (const row of out)
      if (!kinds[row.prefix]) {
        const declared = await kindFor(
          ctx,
          row.workspace,
          row.prefix,
          row.extension_id,
        );
        if (declared) kinds[row.prefix] = declared.kind;
      }
    return {
      objects: out.slice(0, Math.min(args.limit ?? 50, CLI_LIST_MAX)),
      kinds,
    };
  },
});

export const cliKinds = query({
  args: { api_token: v.string() },
  handler: async (ctx, args) => {
    const userId = await tokenUser(ctx, args.api_token);
    if (!userId) return { error: "Unauthorized" };
    const held = await heldKeysFor(ctx, userId);
    const kinds: (ModObjectKind & { mod: string })[] = [];
    for (const key of held)
      for (const { mod, kind } of await kindsIn(ctx, key))
        if (!kinds.some((k) => k.prefix === kind.prefix))
          kinds.push({ ...kind, mod });
    return { kinds };
  },
});
