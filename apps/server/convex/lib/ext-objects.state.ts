import { heldKeysFor } from "./accessKeys";
import { grantRowFor } from "./extGrantRows";
import {
  OBJECT_PREFIX_RE,
  OBJECT_SHORT_ID_RE,
  RESERVED_OBJECT_PREFIXES,
  type ModManifest,
  type ModObjectKind,
} from "@codecast/mods/mods";
import {
  extCollectionCapability,
  extCollectionForObjectKind,
  validateExtCollections,
} from "@codecast/mods/ext-collections";
import { applyGrantEvent } from "../extGrants";
import {
  insertRow,
  patchRow,
  readableIn,
  rowForWrite,
  teamIdOf,
  type RowPatch,
} from "./ext-row-store.state";
import type { Doc, Id } from "../_generated/dataModel";

type Ctx = { db: any };

export const OBJECTS_PER_WORKSPACE = 1000;
export const CLI_LIST_MAX = 500;
const OBJECT_CAPABILITIES = (prefix: string) => [
  extCollectionCapability("read", prefix),
  extCollectionCapability("write", prefix),
];

export type DeclaredKind = { mod: string; kind: ModObjectKind };

export async function kindsIn(
  ctx: Ctx,
  userId: Id<"users">,
  workspace: string,
): Promise<DeclaredKind[]> {
  const mine = await ctx.db
    .query("mods")
    .withIndex("by_user_name", (q: any) => q.eq("user_id", userId))
    .collect();
  const teamId = teamIdOf(ctx, workspace);
  const team = teamId
    ? await ctx.db
        .query("mods")
        .withIndex("by_team_id", (q: any) => q.eq("team_id", teamId))
        .collect()
    : [];
  const out: DeclaredKind[] = [];
  for (const row of [...mine, ...team.filter((r: any) => r.shared)])
    for (const kind of (row.manifest as ModManifest)?.objects ?? [])
      if (!out.some((d) => d.kind.prefix === kind.prefix))
        out.push({ mod: row.name, kind });
  return out;
}

export async function kindFor(
  ctx: Ctx,
  userId: Id<"users">,
  workspace: string,
  prefix: string,
): Promise<DeclaredKind | null> {
  return (
    (await kindsIn(ctx, userId, workspace)).find(
      (d) => d.kind.prefix === prefix,
    ) ?? null
  );
}

async function grantedCollection(
  ctx: Ctx,
  workspace: string,
  prefix: string,
): Promise<{ extension_id: string; collection: string } | null> {
  const grants = await ctx.db
    .query("ext_grants")
    .withIndex("by_workspace_state", (q: any) =>
      q.eq("workspace", workspace).eq("state", "granted"),
    )
    .take(200);
  for (const grant of grants) {
    const declared = (grant.collections ?? []).find(
      (c: any) => c?.prefix === prefix,
    );
    if (declared)
      return { extension_id: grant.extension_id, collection: declared.name };
  }
  return null;
}

function checkStatus(kind: ModObjectKind | undefined, status?: string) {
  if (status === undefined || !kind?.statuses?.length) return;
  if (!kind.statuses.includes(status))
    throw new Error(`status must be one of ${kind.statuses.join(", ")}`);
}

function workspaceFor(
  userId: Id<"users">,
  held: ReadonlySet<string>,
  workspace: string | undefined,
): string {
  const key = workspace ?? `user:${String(userId)}`;
  if (!held.has(key))
    throw new Error("That workspace is not one you belong to");
  return key;
}

type ObjectCreate = {
  workspace?: string;
  prefix: string;
  title: string;
  status?: string;
  fields?: unknown;
  body?: string;
  client_key?: string;
};

export async function createObject(
  ctx: any,
  userId: Id<"users">,
  args: ObjectCreate,
) {
  const held = await heldKeysFor(ctx, userId);
  const workspace = workspaceFor(userId, held, args.workspace);
  const prefix = args.prefix.toLowerCase();
  if (!OBJECT_PREFIX_RE.test(prefix) || RESERVED_OBJECT_PREFIXES.has(prefix))
    throw new Error(`"${prefix}" is not an object kind`);
  if (args.client_key) {
    const existing = await ctx.db
      .query("ext_rows")
      .withIndex("by_client_key", (q: any) =>
        q.eq("client_key", args.client_key),
      )
      .first();
    if (existing && String(existing.user_id) === String(userId))
      return {
        id: existing._id as Id<"ext_rows">,
        short_id: existing.short_id as string,
      };
  }
  const declared = await kindFor(ctx, userId, workspace, prefix);
  if (declared?.kind.external)
    throw new Error(
      `${declared.kind.title} objects live in another system and are never created here`,
    );
  const target = await grantedCollection(ctx, workspace, prefix);
  if (!target)
    throw new Error(
      `No extension in this workspace has a grant for "${prefix}" objects (cast obj grant ${prefix})`,
    );
  const status = args.status ?? declared?.kind.statuses?.[0];
  checkStatus(declared?.kind, status);
  return await insertRow(ctx, userId, held, {
    workspace,
    extension_id: target.extension_id,
    collection: target.collection,
    title: args.title,
    status,
    fields: args.fields ?? {},
    body: args.body,
    client_key: args.client_key,
  });
}

export async function updateObject(
  ctx: any,
  userId: Id<"users">,
  id: Id<"ext_rows">,
  patch: RowPatch,
) {
  const { row, collection } = await rowForWrite(ctx, userId, id);
  const declared = await kindFor(ctx, row.user_id, row.workspace, row.prefix);
  checkStatus(declared?.kind, patch.status);
  return await patchRow(ctx, row, collection, patch);
}

export async function objectByShortId(
  ctx: Ctx,
  userId: Id<"users">,
  shortId: string,
): Promise<Doc<"ext_rows"> | null> {
  const match = OBJECT_SHORT_ID_RE.exec(shortId.toLowerCase());
  if (!match) return null;
  const [, prefix, n] = match;
  const held = await heldKeysFor(ctx, userId);
  const cache = new Map<string, boolean>();
  const found: Doc<"ext_rows">[] = [];
  for (const key of held) {
    const row = await ctx.db
      .query("ext_rows")
      .withIndex("by_workspace_prefix_number", (q: any) =>
        q.eq("workspace", key).eq("prefix", prefix).eq("number", Number(n)),
      )
      .first();
    if (row && (await readableIn(ctx, userId, held, cache, row)))
      found.push(row);
  }
  return found.sort((a, b) => b.updated_at - a.updated_at)[0] ?? null;
}

function union(a: readonly string[], b: readonly string[]): string[] {
  return [...new Set([...a, ...b])];
}

export async function grantObjectKind(
  ctx: any,
  userId: Id<"users">,
  args: { workspace?: string; prefix: string },
) {
  const held = await heldKeysFor(ctx, userId);
  const workspace = workspaceFor(userId, held, args.workspace);
  const prefix = args.prefix.toLowerCase();
  const declared = await kindFor(ctx, userId, workspace, prefix);
  if (!declared)
    throw new Error(
      `No mod you can see in this workspace declares "${prefix}"`,
    );
  if (declared.kind.external)
    throw new Error(`${declared.kind.title} objects are never stored here`);
  const projected = extCollectionForObjectKind(declared.kind);
  if (!projected.ok) throw new Error(projected.errors.join("; "));
  const row = await grantRowFor(ctx, workspace, declared.mod);
  const collections = validateExtCollections([
    ...(row?.collections ?? []).filter(
      (c: any) => c?.name !== projected.collection.name,
    ),
    projected.collection,
  ]);
  if (!collections.ok) throw new Error(collections.errors.join("; "));
  const extra = { collections: collections.collections };
  const wanted = OBJECT_CAPABILITIES(prefix);
  const state = row?.state ?? "uninstalled";
  const apply = (
    build: Parameters<typeof applyGrantEvent>[4],
  ): ReturnType<typeof applyGrantEvent> =>
    applyGrantEvent(ctx, userId, workspace, declared.mod, build, extra);
  if (state === "granted" || state === "suspended") {
    const done = await apply((actor, now) => ({
      type: "update_capabilities",
      actor,
      capabilities: union(row?.capabilities ?? [], wanted),
      now,
    }));
    return { extension_id: declared.mod, workspace, state: done.state };
  }
  const requested = union(
    state === "requested" ? (row?.requested_capabilities ?? []) : [],
    wanted,
  );
  await apply((actor, now) => ({
    type: "request_install",
    actor,
    versionRange: row?.version_range ?? ">=0",
    capabilities: requested,
    now,
  }));
  try {
    const done = await apply((actor, now) => ({
      type: "approve_grant",
      actor,
      capabilities: requested,
      now,
    }));
    return { extension_id: declared.mod, workspace, state: done.state };
  } catch {
    return { extension_id: declared.mod, workspace, state: "requested" };
  }
}
