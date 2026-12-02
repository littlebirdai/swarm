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
import { findConversationByAnyRef } from "./conversationSessionLookup";
import { expireStaleCallsIn, insertBrokerCall } from "./mcpBroker";
import { checkRateLimit, RateLimitError } from "./rateLimit";

export const BROKER_CAPABILITY_TTL_MS = 60 * 60 * 1000;
export const MAX_LIVE_CAPABILITIES_PER_SESSION = 5;
const SESSION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
const SWEEP_BATCH = 200;
const EARLIER_BATCH = 50;
const RATE_LIMITS = {
  mint: ["mcp_broker_mint", 30],
  call: ["mcp_broker_call", 120],
  tools: ["mcp_broker_tools", 60],
} as const;

function refuse(code: string, message: string): never {
  throw new ConvexError({ code, message });
}

async function limitRate(
  ctx: any,
  userId: Id<"users">,
  kind: keyof typeof RATE_LIMITS,
): Promise<void> {
  const [endpoint, limit] = RATE_LIMITS[kind];
  try {
    await checkRateLimit(ctx, userId, endpoint, limit);
  } catch (error) {
    if (error instanceof RateLimitError) refuse("RATE_LIMITED", error.message);
    throw error;
  }
}

export function brokerSessionKey(
  cap: Pick<
    Doc<"mcp_broker_capabilities">,
    "user_id" | "workspace" | "session_id"
  >,
): string {
  return `${cap.user_id}|${cap.workspace}|${cap.session_id}`;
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

async function conversationForSession(
  ctx: any,
  userId: Id<"users">,
  ref: string | undefined,
): Promise<Id<"conversations"> | undefined> {
  if (!ref || ref.length > 128) return undefined;
  const direct = ctx.db.normalizeId("conversations", ref);
  if (direct) {
    const conversation: Doc<"conversations"> | null = await ctx.db.get(direct);
    if (!conversation) return undefined;
    if (conversation.user_id !== userId) refuse("forbidden", "Forbidden");
    return conversation._id;
  }
  const found = await findConversationByAnyRef(ctx, ref, userId);
  return found
    ? (ctx.db.normalizeId("conversations", String(found._id)) ?? undefined)
    : undefined;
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
  if (!(await ctx.db.get(row.user_id)))
    refuse("capability_revoked", "The account was deleted");
  const held = await heldKeysFor(ctx, row.user_id);
  if (!held.has(row.workspace))
    refuse("forbidden", "Workspace access was removed");
  return row;
}

async function activeConnectionsFor(
  ctx: any,
  workspace: string,
): Promise<Doc<"mcp_broker_connections">[]> {
  return await ctx.db
    .query("mcp_broker_connections")
    .withIndex("by_workspace_state", (q: any) =>
      q.eq("workspace", workspace).eq("state", "active"),
    )
    .take(200);
}

export const mintCapability = mutation({
  args: {
    api_token: v.string(),
    session_id: v.string(),
    team_id: v.optional(v.id("teams")),
    conversation_id: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) refuse("unauthenticated", "Not authenticated");
    if (!SESSION_ID_PATTERN.test(args.session_id))
      refuse("invalid_session", "Invalid session id");
    await limitRate(ctx, auth.userId, "mint");
    if (args.team_id)
      await requireTeamMembership(ctx, auth.userId, args.team_id);
    const conversationId = await conversationForSession(
      ctx,
      auth.userId,
      args.conversation_id,
    );
    const workspace = computeWorkspaceKey(
      { user_id: auth.userId, team_id: args.team_id },
      null,
    );
    const now = Date.now();
    const live = (
      (await ctx.db
        .query("mcp_broker_capabilities")
        .withIndex("by_user_session", (q: any) =>
          q.eq("user_id", auth.userId).eq("session_id", args.session_id),
        )
        .order("desc")
        .take(EARLIER_BATCH)) as Doc<"mcp_broker_capabilities">[]
    ).filter((row) => !row.revoked_at && row.expires_at > now);
    for (const row of live.slice(MAX_LIVE_CAPABILITIES_PER_SESSION - 1))
      await ctx.db.patch(row._id, { revoked_at: now });
    const capability = newCapabilitySecret();
    const expiresAt = now + BROKER_CAPABILITY_TTL_MS;
    await ctx.db.insert("mcp_broker_capabilities", {
      token_hash: sha256Hex(capability),
      user_id: auth.userId,
      workspace,
      ...(args.team_id ? { team_id: args.team_id } : {}),
      session_id: args.session_id,
      ...(conversationId ? { conversation_id: conversationId } : {}),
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
    await limitRate(ctx, cap.user_id, "call");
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
      sessionKey: brokerSessionKey(cap),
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
    if (
      !call ||
      !call.session_key ||
      call.session_key !== brokerSessionKey(cap)
    )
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

export const capabilityConnection = internalMutation({
  args: { capability: v.string(), connector_id: v.string() },
  handler: async (ctx, args): Promise<Id<"mcp_broker_connections"> | null> => {
    const cap = await requireCapability(ctx, args.capability);
    await limitRate(ctx, cap.user_id, "tools");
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
      workspace: row.workspace,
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
      await ctx.runMutation(internal.mcpBrokerCapability.capabilityConnection, {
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
    const revoked = await ctx.db
      .query("mcp_broker_capabilities")
      .withIndex("by_revoked", (q: any) => q.gt("revoked_at", 0))
      .take(SWEEP_BATCH);
    const gone = new Set([...due, ...revoked].map((row) => row._id));
    for (const id of gone) await ctx.db.delete(id);
    const { expired } = await expireStaleCallsIn(ctx);
    return { deleted: gone.size, expired };
  },
});
