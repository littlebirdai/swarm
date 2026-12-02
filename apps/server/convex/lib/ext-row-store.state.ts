import { getAuthUserId } from "@convex-dev/auth/server";
import {
  accessStampFor,
  authorizedFor,
  computeWorkspaceKeyDb,
  heldKeysFor,
  parseWorkspaceKey,
  resolveWorkspaceKey,
} from "./accessKeys";
import { canAccessConversation } from "./access";
import { grantRowFor, grantStateOf } from "./extGrantRows";
import { authorizeExtensionCall } from "@codecast/mods/ext-grants";
import {
  extCollectionCapability,
  projectExtRowKeys,
  validateExtCollection,
  validateExtRowFields,
  type ExtCollectionDecl,
} from "@codecast/mods/ext-collections";
import type { Doc, Id } from "../_generated/dataModel";

const TITLE_MAX = 500;
const STATUS_MAX = 64;
const BODY_MAX = 64 * 1024;

type Ctx = { db: any };
type Mode = "read" | "write";

export async function requireUser(ctx: any): Promise<Id<"users">> {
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

export function teamIdOf(ctx: Ctx, workspace: string): Id<"teams"> | undefined {
  const ws = parseWorkspaceKey(workspace);
  if (ws?.type !== "team") return undefined;
  return ctx.db.normalizeId("teams", ws.teamId) ?? undefined;
}

const KEY_FIELDS = ["k1", "k2", "k3", "k4"] as const;
export const KEY_INDEX = {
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

export type CreateArgs = {
  workspace: string;
  extension_id: string;
  collection: string;
  title: string;
  status?: string;
  fields?: unknown;
  body?: string;
  project_id?: Id<"projects">;
  conversation_id?: Id<"conversations">;
  client_key?: string;
};

export async function insertRow(
  ctx: any,
  userId: Id<"users">,
  held: ReadonlySet<string>,
  args: CreateArgs,
) {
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
    .withIndex("by_workspace_prefix_number", (q: any) =>
      q.eq("workspace", args.workspace).eq("prefix", collection.prefix),
    )
    .order("desc")
    .first();
  const number = (last?.number ?? 0) + 1;
  const now = Date.now();
  const team_id = teamIdOf(ctx, args.workspace);
  const keys = projectExtRowKeys(collection, fields);
  const id: Id<"ext_rows"> = await ctx.db.insert("ext_rows", {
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
    ...(args.client_key !== undefined ? { client_key: args.client_key } : {}),
    created_at: now,
    updated_at: now,
  });
  return { id, short_id: `${collection.prefix}-${number}` };
}
export async function rowForWrite(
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

export type RowPatch = {
  title?: string;
  status?: string;
  fields?: unknown;
  body?: string;
  archived?: boolean;
};

export async function patchRow(
  ctx: any,
  row: Doc<"ext_rows">,
  collection: ExtCollectionDecl,
  args: RowPatch,
) {
  const patch: Record<string, unknown> = { updated_at: Date.now() };
  if (args.title !== undefined)
    patch.title = checkText(args.title, args.status, args.body);
  else checkText(row.title, args.status, args.body);
  if (args.status !== undefined) patch.status = args.status;
  if (args.body !== undefined) patch.body = args.body;
  if (args.archived !== undefined) patch.archived = args.archived;
  if (args.fields !== undefined) {
    const valid = validateExtRowFields(collection, args.fields);
    if (!valid.ok) throw new Error(valid.error);
    const fields = cleanFields({ ...(row.fields ?? {}), ...valid.fields });
    patch.fields = fields;
    Object.assign(patch, keyPatch(collection, fields));
  }
  await ctx.db.patch(row._id, patch);
  return { id: row._id, short_id: row.short_id };
}
export async function readable(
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
export async function readableIn(
  ctx: Ctx,
  userId: Id<"users">,
  held: ReadonlySet<string>,
  cache: Map<string, boolean>,
  row: Doc<"ext_rows">,
): Promise<boolean> {
  const key = `${row.workspace}\u0000${row.extension_id}\u0000${row.collection}`;
  const known = cache.get(key);
  if (known !== undefined) return known;
  const ok = await readable(ctx, userId, row, held);
  cache.set(key, ok);
  return ok;
}
