import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { mutation, query } from "./functions";
import { heldKeysFor, parseWorkspaceKey } from "./lib/accessKeys";
import { recordAuthorityEvent } from "./lib/authorityEvents";
import {
  transitionExtGrant,
  type ExtGrantActor,
  type ExtGrantEvent,
} from "@codecast/mods/ext-grants";
import { validateExtCollections } from "@codecast/mods/ext-collections";
import { grantRowFor, grantStateOf } from "./lib/extGrantRows";
import { failOpenLocalCalls } from "./lib/localModGrant";
import { verifyApiToken } from "@platform/auth/convex";
import type { Doc, Id } from "./_generated/dataModel";

const EXTENSION_ID_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/;

type Ctx = { db: any };

async function actorFor(
  ctx: Ctx,
  userId: Id<"users">,
  workspace: string,
): Promise<ExtGrantActor> {
  const ws = parseWorkspaceKey(workspace);
  if (ws?.type !== "team") return { userId: String(userId) };
  const teamId = ctx.db.normalizeId("teams", ws.teamId);
  if (!teamId) return { userId: String(userId), teamRole: null };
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

async function ownsMachine(
  ctx: Ctx,
  userId: Id<"users">,
  machineId: string,
): Promise<boolean> {
  const device = await ctx.db
    .query("devices")
    .withIndex("by_user_device", (q: any) =>
      q.eq("user_id", userId).eq("device_id", machineId),
    )
    .first();
  return !!device;
}

function teamIdOf(ctx: Ctx, workspace: string): Id<"teams"> | undefined {
  const ws = parseWorkspaceKey(workspace);
  if (ws?.type !== "team") return undefined;
  return ctx.db.normalizeId("teams", ws.teamId) ?? undefined;
}

function checkKeys(workspace: string, extensionId: string): void {
  if (!parseWorkspaceKey(workspace))
    throw new Error(`Unknown workspace "${workspace}"`);
  if (!EXTENSION_ID_RE.test(extensionId))
    throw new Error(`Invalid extension id "${extensionId}"`);
}

async function requireUser(ctx: any): Promise<Id<"users">> {
  const userId = await getAuthUserId(ctx);
  if (!userId) throw new Error("Not authenticated");
  return userId;
}

type ApplyExtra = { collections?: unknown[] };

export async function applyGrantEvent(
  ctx: any,
  userId: Id<"users">,
  workspace: string,
  extensionId: string,
  build: (actor: ExtGrantActor, now: number) => ExtGrantEvent,
  extra: ApplyExtra = {},
) {
  checkKeys(workspace, extensionId);
  const actor = await actorFor(ctx, userId, workspace);
  const row = await grantRowFor(ctx, workspace, extensionId);
  const before = grantStateOf(row, extensionId, workspace);
  const now = Date.now();
  const event = build(actor, now);
  const result = transitionExtGrant(before, event);
  if (!result.ok) throw new Error(result.message);
  const next = result.state;
  const team_id = teamIdOf(ctx, workspace);
  const fields = {
    version_range: next.versionRange,
    state: next.phase,
    capabilities: next.capabilities,
    requested_capabilities: next.requestedCapabilities,
    requested_by: next.requestedBy
      ? (next.requestedBy as Id<"users">)
      : undefined,
    granted_by: next.grantedBy ? (next.grantedBy as Id<"users">) : undefined,
    machine_id: next.machineId,
    granted_by_machine_owner: next.grantedByMachineOwner,
    updated_at: now,
    revoked_at: next.phase === "revoked" ? now : undefined,
    ...(extra.collections ? { collections: extra.collections } : {}),
    ...(next.phase === "uninstalled" ? { collections: [] } : {}),
  };
  let id: Id<"ext_grants">;
  if (row) {
    id = row._id;
    await ctx.db.patch(row._id, fields);
  } else {
    id = await ctx.db.insert("ext_grants", {
      extension_id: extensionId,
      workspace,
      ...(team_id ? { team_id } : {}),
      user_id: userId,
      collections: [],
      created_at: now,
      ...Object.fromEntries(
        Object.entries(fields).filter(([, value]) => value !== undefined),
      ),
    });
  }
  await recordAuthorityEvent(ctx, {
    kind:
      event.type === "request_install"
        ? "ext_grant_requested"
        : next.phase === "revoked" || next.phase === "uninstalled"
          ? "ext_grant_revoked"
          : "ext_grant_changed",
    actor_user_id: userId,
    ...(team_id ? { team_id } : {}),
    role_id: extensionId,
    detail: {
      before: {
        state: before.phase,
        capabilities: before.capabilities,
        machine_id: before.machineId,
      },
      after: {
        event: event.type,
        state: next.phase,
        capabilities: next.capabilities,
        machine_id: next.machineId,
        version_range: next.versionRange,
        requested_capabilities: next.requestedCapabilities,
      },
    },
  });
  return { id, state: next.phase, capabilities: next.capabilities };
}

const target = { workspace: v.string(), extension_id: v.string() };

export const requestInstall = mutation({
  args: {
    ...target,
    version_range: v.string(),
    capabilities: v.array(v.string()),
    collections: v.optional(v.array(v.any())),
  },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    const collections = validateExtCollections(args.collections ?? []);
    if (!collections.ok) throw new Error(collections.errors.join("; "));
    return applyGrantEvent(
      ctx,
      userId,
      args.workspace,
      args.extension_id,
      (actor, now) => ({
        type: "request_install",
        actor,
        versionRange: args.version_range,
        capabilities: args.capabilities,
        now,
      }),
      { collections: collections.collections },
    );
  },
});

export async function machineFacts(
  ctx: any,
  userId: Id<"users">,
  machineId: string | undefined,
) {
  if (machineId === undefined) return {};
  return {
    machineId,
    grantedByMachineOwner: await ownsMachine(ctx, userId, machineId),
  };
}

export type GrantMove =
  | "approve"
  | "suspend"
  | "resume"
  | "revoke"
  | "uninstall";

export async function moveGrant(
  ctx: any,
  userId: Id<"users">,
  workspace: string,
  extensionId: string,
  move: GrantMove,
  options: { capabilities?: string[]; machineId?: string } = {},
) {
  if (move === "approve" && options.capabilities === undefined)
    throw new Error(
      "approve names the capabilities it grants (--capability, or --no-capabilities)",
    );
  if (move === "approve" || move === "resume") {
    const row =
      move === "resume" ? await grantRowFor(ctx, workspace, extensionId) : null;
    const machine = await machineFacts(
      ctx,
      userId,
      options.machineId ?? row?.machine_id,
    );
    return applyGrantEvent(ctx, userId, workspace, extensionId, (actor, now) =>
      move === "resume"
        ? { type: "resume", actor, ...machine, now }
        : {
            type: "approve_grant",
            actor,
            capabilities: options.capabilities ?? [],
            ...machine,
            now,
          },
    );
  }
  const result = await applyGrantEvent(
    ctx,
    userId,
    workspace,
    extensionId,
    (actor, now) => ({ type: move, actor, now }),
  );
  await failOpenLocalCalls(
    ctx,
    workspace,
    extensionId,
    `the extension grant is ${result.state}`,
  );
  return result;
}

export const approveGrant = mutation({
  args: {
    ...target,
    capabilities: v.array(v.string()),
    machine_id: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    return moveGrant(
      ctx,
      userId,
      args.workspace,
      args.extension_id,
      "approve",
      {
        capabilities: args.capabilities,
        machineId: args.machine_id,
      },
    );
  },
});

export const updateGrantCapabilities = mutation({
  args: {
    ...target,
    capabilities: v.array(v.string()),
    machine_id: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    const row = await grantRowFor(ctx, args.workspace, args.extension_id);
    const machineId = args.machine_id ?? row?.machine_id;
    const machine = await machineFacts(ctx, userId, machineId);
    return applyGrantEvent(
      ctx,
      userId,
      args.workspace,
      args.extension_id,
      (actor, now) => ({
        type: "update_capabilities",
        actor,
        capabilities: args.capabilities,
        ...machine,
        now,
      }),
    );
  },
});

function simpleMove(move: "suspend" | "resume" | "revoke" | "uninstall") {
  return mutation({
    args: target,
    handler: async (ctx, args) => {
      const userId = await requireUser(ctx);
      return moveGrant(ctx, userId, args.workspace, args.extension_id, move);
    },
  });
}

export const resumeGrant = simpleMove("resume");
export const suspendGrant = simpleMove("suspend");
export const revokeGrant = simpleMove("revoke");
export const uninstallGrant = simpleMove("uninstall");

function publicGrant(row: Doc<"ext_grants">) {
  return {
    extension_id: row.extension_id,
    version_range: row.version_range,
    workspace: row.workspace,
    state: row.state,
    capabilities: row.capabilities,
    requested_capabilities: row.requested_capabilities,
    collections: row.collections,
    granted_by: row.granted_by,
    machine_id: row.machine_id,
    updated_at: row.updated_at,
    revoked_at: row.revoked_at,
  };
}

async function mayRead(ctx: Ctx, userId: Id<"users">, workspace: string) {
  return (await heldKeysFor(ctx, userId)).has(workspace);
}

export const getGrant = query({
  args: target,
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId || !(await mayRead(ctx, userId, args.workspace))) return null;
    const row = await grantRowFor(ctx, args.workspace, args.extension_id);
    return row ? publicGrant(row) : null;
  },
});

export const listWorkspaceGrants = query({
  args: { workspace: v.string() },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId || !(await mayRead(ctx, userId, args.workspace))) return [];
    const rows = await ctx.db
      .query("ext_grants")
      .withIndex("by_workspace_extension", (q) =>
        q.eq("workspace", args.workspace),
      )
      .take(200);
    return rows.map(publicGrant);
  },
});

async function cliUser(ctx: any, apiToken: string) {
  const verified = await verifyApiToken(ctx, apiToken);
  return verified ? (verified.userId as Id<"users">) : null;
}

const cliWorkspaceArgs = {
  api_token: v.string(),
  team_id: v.optional(v.id("teams")),
  personal: v.optional(v.boolean()),
};

function cliWorkspaceKey(
  userId: Id<"users">,
  args: { team_id?: Id<"teams">; personal?: boolean },
): string | null {
  if (args.team_id) return `team:${String(args.team_id)}`;
  return args.personal ? `user:${String(userId)}` : null;
}

export const cliListGrants = query({
  args: cliWorkspaceArgs,
  handler: async (ctx, args) => {
    const userId = await cliUser(ctx, args.api_token);
    if (!userId) return { error: "Unauthorized" };
    const workspace = cliWorkspaceKey(userId, args);
    if (!workspace) return { error: "name a workspace: --team or personal" };
    if (!(await mayRead(ctx, userId, workspace)))
      return { error: "you have no access to that workspace" };
    const rows = await ctx.db
      .query("ext_grants")
      .withIndex("by_workspace_extension", (q) => q.eq("workspace", workspace))
      .take(200);
    return { workspace, grants: rows.map(publicGrant) };
  },
});

export const cliMoveGrant = mutation({
  args: {
    ...cliWorkspaceArgs,
    extension_id: v.string(),
    move: v.union(
      v.literal("approve"),
      v.literal("suspend"),
      v.literal("resume"),
      v.literal("revoke"),
    ),
    capabilities: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    const userId = await cliUser(ctx, args.api_token);
    if (!userId) return { error: "Unauthorized" };
    const workspace = cliWorkspaceKey(userId, args);
    if (!workspace) return { error: "name a workspace: --team or personal" };
    try {
      return {
        workspace,
        ...(await moveGrant(
          ctx,
          userId,
          workspace,
          args.extension_id,
          args.move,
          { capabilities: args.capabilities },
        )),
      };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  },
});
