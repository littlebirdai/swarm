import { ConvexError, v } from "convex/values";
import { sha256Hex } from "@codecast/edge-contract/sha256";
import { brokerConnectionServes } from "@codecast/connectors/mcp-broker-state";
import {
  BROKER_CAPABILITY_PREFIX,
  isBrokerCapability,
} from "@codecast/connectors/mcp-broker-upstream";
import {
  action,
  internalMutation,
  internalQuery,
  mutation,
  query,
} from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { verifyApiToken } from "./apiTokens";
import { requireTeamMembership } from "./lib/access";
import { computeWorkspaceKey, heldKeysFor } from "./lib/accessKeys";
import { expireStaleCallsIn, insertBrokerCall } from "./mcpBroker";

export const BROKER_CAPABILITY_TTL_MS = 60 * 60 * 1000;
const SESSION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
const SWEEP_BATCH = 200;

function refuse(code: string, message: string): never {
  throw new ConvexError({ code, message });
}

function newCapabilitySecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const body = btoa(String.fromCharCode(...bytes))
    .replace(/\+/gu, "-")
    .replace(/\//gu, "_")
    .replace(/=+$/u, "");
  return `${BROKER_CAPABILITY_PREFIX}${body}`;
}

async function requireCapability(
  ctx: any,
  capability: string,
): Promise<Doc<"mcp_broker_capabilities">> {
  if (!isBrokerCapability(capability))
    refuse("capability_invalid", "Invalid broker capability");
  const row: Doc<"mcp_broker_capabilities"> | null = await ctx.db
    .query("mcp_broker_capabilities")
    .withIndex("by_token_hash", (q: any) =>
      q.eq("token_hash", sha256Hex(capability)),
    )
    .first();
  if (!row) refuse("capability_invalid", "Invalid broker capability");
  if (row.revoked_at) refuse("capability_revoked", "Broker capability revoked");
  if (row.expires_at <= Date.now())
    refuse("capability_expired", "Broker capability expired");
  const held = await heldKeysFor(ctx, row.user_id);
  if (!held.has(row.workspace))
    refuse("forbidden", "Workspace access was removed");
  return row;
}

async function activeConnectionsFor(
  ctx: any,
  workspace: string,
): Promise<Doc<"mcp_broker_connections">[]> {
  const rows: Doc<"mcp_broker_connections">[] = await ctx.db
    .query("mcp_broker_connections")
    .withIndex("by_workspace_state", (q: any) =>
      q.eq("workspace", workspace).eq("state", "active"),
    )
    .take(200);
  return rows;
}

export const mintCapability = mutation({
  args: {
    api_token: v.string(),
    session_id: v.string(),
    team_id: v.optional(v.id("teams")),
    conversation_id: v.optional(v.id("conversations")),
  },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) refuse("unauthenticated", "Not authenticated");
    if (!SESSION_ID_PATTERN.test(args.session_id))
      refuse("invalid_session", "Invalid session id");
    if (args.team_id)
      await requireTeamMembership(ctx, auth.userId, args.team_id);
    if (args.conversation_id) {
      const conversation = await ctx.db.get(args.conversation_id);
      if (!conversation || conversation.user_id !== auth.userId)
        refuse("forbidden", "Forbidden");
    }
    const workspace = computeWorkspaceKey(
      { user_id: auth.userId, team_id: args.team_id },
      null,
    );
    const now = Date.now();
    const earlier: Doc<"mcp_broker_capabilities">[] = await ctx.db
      .query("mcp_broker_capabilities")
      .withIndex("by_user_session", (q: any) =>
        q.eq("user_id", auth.userId).eq("session_id", args.session_id),
      )
      .collect();
    for (const row of earlier)
      if (!row.revoked_at) await ctx.db.patch(row._id, { revoked_at: now });
    const capability = newCapabilitySecret();
    const expiresAt = now + BROKER_CAPABILITY_TTL_MS;
    await ctx.db.insert("mcp_broker_capabilities", {
      token_hash: sha256Hex(capability),
      user_id: auth.userId,
      workspace,
      ...(args.team_id ? { team_id: args.team_id } : {}),
      session_id: args.session_id,
      ...(args.conversation_id
        ? { conversation_id: args.conversation_id }
        : {}),
      expires_at: expiresAt,
      created_at: now,
    });
    return { capability, expires_at: expiresAt };
  },
});

export const revokeCapability = mutation({
  args: { capability: v.string() },
  handler: async (ctx, args) => {
    if (!isBrokerCapability(args.capability)) return { revoked: false };
    const row = await ctx.db
      .query("mcp_broker_capabilities")
      .withIndex("by_token_hash", (q: any) =>
        q.eq("token_hash", sha256Hex(args.capability)),
      )
      .first();
    if (!row || row.revoked_at) return { revoked: false };
    await ctx.db.patch(row._id, { revoked_at: Date.now() });
    return { revoked: true };
  },
});

export const connectionsForCapability = query({
  args: { capability: v.string() },
  handler: async (ctx, args) => {
    const cap = await requireCapability(ctx, args.capability);
    const rows = await activeConnectionsFor(ctx, cap.workspace);
    return rows.map((row) => ({
      connection_id: row._id,
      connector_id: row.connector_id,
      read_allowlist: row.read_allowlist,
    }));
  },
});

export const callForCapability = mutation({
  args: {
    capability: v.string(),
    connector_id: v.string(),
    tool_name: v.string(),
    args_json: v.string(),
    worker_permission_mode: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const cap = await requireCapability(ctx, args.capability);
    const connection = (await activeConnectionsFor(ctx, cap.workspace)).find(
      (row) => row.connector_id === args.connector_id,
    );
    if (!connection)
      refuse("connection_unavailable", "No active connection with that name");
    return insertBrokerCall(ctx, {
      userId: cap.user_id,
      connection,
      toolName: args.tool_name,
      argsJson: args.args_json,
      conversationId: cap.conversation_id,
      capabilityId: cap._id,
      workerPermissionMode: args.worker_permission_mode ?? "default",
    });
  },
});

export const statusForCapability = query({
  args: { capability: v.string(), call_id: v.string() },
  handler: async (ctx, args) => {
    const cap = await requireCapability(ctx, args.capability);
    const callId = ctx.db.normalizeId("mcp_broker_calls", args.call_id);
    const call = callId ? await ctx.db.get(callId) : null;
    if (!call || call.capability_id !== cap._id)
      refuse("forbidden", "This call belongs to another session");
    const lapsed =
      (call.state === "pending_approval" || call.state === "approved") &&
      call.expires_at <= Date.now();
    return {
      call_id: call._id,
      state: lapsed ? ("settled_expired" as const) : call.state,
      settled_reason: lapsed ? "approval_expired" : call.settled_reason,
      expires_at: call.expires_at,
      ...(call.state === "settled_ok" && call.result_json !== undefined
        ? { result_json: call.result_json }
        : {}),
      ...(call.state === "settled_error" && call.error_message
        ? { error_message: call.error_message }
        : {}),
    };
  },
});

export const capabilityConnection = internalQuery({
  args: { capability: v.string(), connector_id: v.string() },
  handler: async (ctx, args): Promise<Id<"mcp_broker_connections"> | null> => {
    const cap = await requireCapability(ctx, args.capability);
    const row = (await activeConnectionsFor(ctx, cap.workspace)).find(
      (connection) => connection.connector_id === args.connector_id,
    );
    return row?._id ?? null;
  },
});

export const connectionForTools = internalQuery({
  args: { connection_id: v.id("mcp_broker_connections") },
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.connection_id);
    if (!row) return null;
    return {
      endpoint_url: row.endpoint_url,
      credential_installation_id: row.credential_installation_id,
      serves: brokerConnectionServes(row.state),
    };
  },
});

export const toolsForCapability = action({
  args: { capability: v.string(), connector_id: v.string() },
  handler: async (
    ctx,
    args,
  ): Promise<
    | {
        ok: true;
        tools: { name: string; description?: string; inputSchema?: unknown }[];
      }
    | { ok: false; error: string }
  > => {
    const connectionId: Id<"mcp_broker_connections"> | null =
      await ctx.runQuery(internal.mcpBrokerCapability.capabilityConnection, {
        capability: args.capability,
        connector_id: args.connector_id,
      });
    if (!connectionId) return { ok: false, error: "connection_unavailable" };
    return await ctx.runAction(internal.mcpBrokerForward.listUpstreamTools, {
      connection_id: connectionId,
    });
  },
});

export const sweepCapabilities = internalMutation({
  args: {},
  handler: async (ctx) => {
    const due = await ctx.db
      .query("mcp_broker_capabilities")
      .withIndex("by_expires", (q: any) => q.lte("expires_at", Date.now()))
      .take(SWEEP_BATCH);
    for (const row of due) await ctx.db.delete(row._id);
    const { expired } = await expireStaleCallsIn(ctx);
    return { deleted: due.length, expired };
  },
});
