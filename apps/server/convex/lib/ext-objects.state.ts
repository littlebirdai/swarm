import { heldKeysFor, parseWorkspaceKey } from "./accessKeys";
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
import { actorMayGrant, type ExtGrantActor } from "@codecast/mods/ext-grants";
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
  workspace: string,
): Promise<DeclaredKind[]> {
  const ws = parseWorkspaceKey(workspace);
  if (!ws) return [];
  const teamId = ws.type === "team" ? teamIdOf(ctx, workspace) : undefined;
  const ownerId =
    ws.type === "personal" ? ctx.db.normalizeId("users", ws.userId) : null;
  const mods = teamId
    ? (
        await ctx.db
          .query("mods")
          .withIndex("by_team_id", (q: any) => q.eq("team_id", teamId))
          .collect()
      ).filter((r: any) => r.shared === true)
    : ownerId
      ? await ctx.db
          .query("mods")
          .withIndex("by_user_name", (q: any) => q.eq("user_id", ownerId))
          .collect()
      : [];
  const out: DeclaredKind[] = [];
  for (const row of mods)
    for (const kind of (row.manifest as ModManifest)?.objects ?? [])
      out.push({ mod: row.name, kind });
  return out;
}

export async function kindFor(
  ctx: Ctx,
  workspace: string,
  prefix: string,
  extensionId: string,
): Promise<DeclaredKind | null> {
  return (
    (await kindsIn(ctx, workspace)).find(
      (d) => d.mod === extensionId && d.kind.prefix === prefix,
    ) ?? null
  );
}

const LIVE_GRANT_STATES = new Set(["requested", "granted", "suspended"]);

async function workspaceGrants(ctx: Ctx, workspace: string) {
  return await ctx.db
    .query("ext_grants")
    .withIndex("by_workspace_extension", (q: any) =>
      q.eq("workspace", workspace),
    )
    .take(200);
}

function declaredPrefix(grant: any, prefix: string): any {
  return (grant.collections ?? []).find((c: any) => c?.prefix === prefix);
}

async function grantedCollection(
  ctx: Ctx,
  workspace: string,
  prefix: string,
): Promise<{ extension_id: string; collection: string } | null> {
  for (const grant of await workspaceGrants(ctx, workspace)) {
    if (grant.state !== "granted") continue;
    const declared = declaredPrefix(grant, prefix);
    if (
      declared &&
      (grant.capabilities ?? []).includes(
        extCollectionCapability("write", declared.name),
      )
    )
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
  const target = await grantedCollection(ctx, workspace, prefix);
  if (!target)
    throw new Error(
      `No extension in this workspace has a grant for "${prefix}" objects (cast obj grant ${prefix})`,
    );
  if (args.client_key) {
    const existing = await ctx.db
      .query("ext_rows")
      .withIndex("by_workspace_user_client_key", (q: any) =>
        q
          .eq("workspace", workspace)
          .eq("user_id", userId)
          .eq("client_key", args.client_key),
      )
      .first();
    if (existing && existing.prefix === prefix)
      return {
        id: existing._id as Id<"ext_rows">,
        short_id: existing.short_id as string,
      };
  }
  const declared = await kindFor(ctx, workspace, prefix, target.extension_id);
  if (declared?.kind.external)
    throw new Error(
      `${declared.kind.title} objects live in another system and are never created here`,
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
  const declared = await kindFor(
    ctx,
    row.workspace,
    row.prefix,
    row.extension_id,
  );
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

async function actorIn(
  ctx: Ctx,
  userId: Id<"users">,
  workspace: string,
): Promise<ExtGrantActor> {
  const teamId = teamIdOf(ctx, workspace);
  if (!teamId) return { userId: String(userId) };
  const membership = await ctx.db
    .query("team_memberships")
    .withIndex("by_user_team", (q: any) =>
      q.eq("user_id", userId).eq("team_id", teamId),
    )
    .first();
  return {
    userId: String(userId),
    teamRole: !membership
      ? null
      : membership.role === "admin"
        ? "admin"
        : "member",
  };
}

async function machineFactsFor(
  ctx: Ctx,
  userId: Id<"users">,
  machineId: string | undefined,
) {
  if (!machineId) return {};
  const device = await ctx.db
    .query("devices")
    .withIndex("by_user_device", (q: any) =>
      q.eq("user_id", userId).eq("device_id", machineId),
    )
    .first();
  return { machineId, grantedByMachineOwner: !!device };
}

export async function grantObjectKind(
  ctx: any,
  userId: Id<"users">,
  args: { workspace?: string; prefix: string },
) {
  const held = await heldKeysFor(ctx, userId);
  const workspace = workspaceFor(userId, held, args.workspace);
  const prefix = args.prefix.toLowerCase();
  const candidates = (await kindsIn(ctx, workspace)).filter(
    (d) => d.kind.prefix === prefix,
  );
  if (!candidates.length)
    throw new Error(
      `No mod you can see in this workspace declares "${prefix}"`,
    );
  if (candidates.length > 1)
    throw new Error(
      `More than one mod in this workspace declares "${prefix}": ${candidates.map((d) => d.mod).join(", ")}`,
    );
  const declared = candidates[0];
  if (declared.kind.external)
    throw new Error(`${declared.kind.title} objects are never stored here`);
  const grants = await workspaceGrants(ctx, workspace);
  const claimant = grants.find(
    (g: any) =>
      g.extension_id !== declared.mod &&
      LIVE_GRANT_STATES.has(g.state) &&
      declaredPrefix(g, prefix),
  );
  if (claimant)
    throw new Error(
      `${claimant.extension_id} already holds "${prefix}" objects in this workspace`,
    );
  const projected = extCollectionForObjectKind(declared.kind);
  if (!projected.ok) throw new Error(projected.errors.join("; "));
  const row = grants.find((g: any) => g.extension_id === declared.mod) ?? null;
  const collections = validateExtCollections([
    ...(row?.collections ?? []).filter(
      (c: any) => c?.name !== projected.collection.name,
    ),
    projected.collection,
  ]);
  if (!collections.ok) throw new Error(collections.errors.join("; "));
  const extra = { collections: collections.collections };
  const wanted = OBJECT_CAPABILITIES(projected.collection.name);
  const state = row?.state ?? "uninstalled";
  const mayGrant = actorMayGrant(
    workspace,
    await actorIn(ctx, userId, workspace),
  );
  const apply = (build: Parameters<typeof applyGrantEvent>[4]) =>
    applyGrantEvent(ctx, userId, workspace, declared.mod, build, extra);
  const result = (phase: string) => ({
    extension_id: declared.mod,
    workspace,
    state: phase,
  });
  if (state === "granted" || state === "suspended") {
    if (!mayGrant)
      throw new Error(
        "Only a team admin may grant extension capabilities in a team workspace",
      );
    const machine = await machineFactsFor(ctx, userId, row?.machine_id);
    const done = await apply((actor, now) => ({
      type: "update_capabilities",
      actor,
      capabilities: union(row?.capabilities ?? [], wanted),
      ...machine,
      now,
    }));
    return result(done.state);
  }
  if (!mayGrant || state !== "requested") {
    const requested = await apply((actor, now) => ({
      type: "request_install",
      actor,
      versionRange: row?.version_range ?? ">=0",
      capabilities: union(
        state === "requested" ? (row?.requested_capabilities ?? []) : [],
        wanted,
      ),
      now,
    }));
    if (!mayGrant) return result(requested.state);
  }
  const done = await apply((actor, now) => ({
    type: "approve_grant",
    actor,
    capabilities: wanted,
    now,
  }));
  return result(done.state);
}

export function buildModObjectCreateArgs(
  userId: Id<"users">,
  opts: any,
  result: unknown,
) {
  const sent = result && typeof result === "object" ? (result as any) : {};
  return {
    prefix: sent.prefix ?? opts?.prefix,
    title: sent.title ?? opts?.title,
    status: sent.status ?? opts?.status,
    fields: sent.fields ?? opts?.fields,
    body: sent.body ?? opts?.body,
    workspace:
      sent.workspace ??
      opts?.workspace ??
      (opts?.team_id ? `team:${opts.team_id}` : `user:${userId}`),
    client_key: sent.client_key ?? opts?.client_key,
  };
}
