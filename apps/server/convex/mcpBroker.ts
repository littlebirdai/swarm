import { ConvexError, v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import {
  admitBrokerCall,
  brokerCallDigestMatches,
  brokerEndpointRefusal,
  canonicalBrokerJson,
  classifyBrokerTool,
  computeBrokerCallDigest,
  DEFAULT_BROKER_APPROVAL_TTL_MS,
  isBrokerToolName,
  normalizeReadAllowlist,
  scrubBrokerText,
} from "@codecast/connectors/mcp-broker-policy";
import {
  brokerConnectionServes,
  INITIAL_BROKER_CONNECTION_STATE,
  isBrokerCallSettled,
  transitionBrokerCall,
  transitionBrokerConnection,
  type BrokerCallEvent,
} from "@codecast/connectors/mcp-broker-state";
import { MAX_BROKER_RESULT_BYTES } from "@codecast/connectors/mcp-broker-upstream";
import { brokerCredentialPinRefusal } from "@codecast/connectors/mcp-broker-credential-pin";
import { internalMutation, mutation, query } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { requireTeamMembership } from "./lib/access";
import { computeWorkspaceKey, heldKeysFor } from "./lib/accessKeys";
import { brokerOwnHosts } from "./lib/mcpBrokerUpstream";
import { recordAuthorityEvent } from "./lib/authorityEvents";

const MAX_ARGS_JSON_BYTES = 64 * 1024;
const MAX_NOTE_LENGTH = 2_000;
const EXPIRE_BATCH = 200;
const SETTLE_BATCH = 500;
export const BROKER_FORWARD_LEASE_MS = 2 * 60 * 1000;
const OPEN_CALL_STATES = [
  "received",
  "policy_checked",
  "read_allowed",
  "pending_approval",
  "approved",
] as const;

const connectionEvent = v.union(
  v.literal("activate"),
  v.literal("suspend"),
  v.literal("resume"),
  v.literal("revoke"),
  v.literal("token_refresh_failed"),
  v.literal("token_refreshed"),
);

function refuse(code: string, message: string): never {
  throw new ConvexError({ code, message });
}

async function requireUser(ctx: any): Promise<Id<"users">> {
  const userId = await getAuthUserId(ctx);
  if (!userId) refuse("unauthenticated", "Not authenticated");
  return userId;
}

async function workspaceFor(
  ctx: any,
  userId: Id<"users">,
  teamId: Id<"teams"> | undefined,
): Promise<string> {
  if (teamId) await requireTeamMembership(ctx, userId, teamId);
  return computeWorkspaceKey({ user_id: userId, team_id: teamId }, null);
}

async function requireWorkspaceAccess(
  ctx: any,
  userId: Id<"users">,
  row: { workspace: string },
): Promise<void> {
  const held = await heldKeysFor(ctx, userId);
  if (!held.has(row.workspace)) refuse("forbidden", "Forbidden");
}

async function requireConnection(
  ctx: any,
  userId: Id<"users">,
  connectionId: Id<"mcp_broker_connections">,
): Promise<Doc<"mcp_broker_connections">> {
  const connection = await ctx.db.get(connectionId);
  if (!connection) refuse("not_found", "Connection not found");
  await requireWorkspaceAccess(ctx, userId, connection);
  return connection;
}

async function settleOpenCalls(
  ctx: any,
  connectionId: Id<"mcp_broker_connections">,
  now: number,
): Promise<number> {
  let settled = 0;
  for (const state of OPEN_CALL_STATES) {
    const calls: Doc<"mcp_broker_calls">[] = await ctx.db
      .query("mcp_broker_calls")
      .withIndex("by_connection_state", (q: any) =>
        q.eq("connection_id", connectionId).eq("state", state),
      )
      .take(SETTLE_BATCH);
    for (const call of calls) {
      if (await applyCallEvent(ctx, call, { type: "connection_revoked" }, now))
        settled += 1;
    }
  }
  return settled;
}

async function applyCallEvent(
  ctx: any,
  call: Doc<"mcp_broker_calls">,
  event: BrokerCallEvent,
  now: number,
  extra: Partial<Doc<"mcp_broker_calls">> = {},
): Promise<boolean> {
  const next = transitionBrokerCall(call.state, event);
  if (!next.ok) return false;
  await ctx.db.patch(call._id, {
    ...extra,
    state: next.state,
    updated_at: now,
    ...(next.settledReason ? { settled_reason: next.settledReason } : {}),
    ...(isBrokerCallSettled(next.state) ? { settled_at: now } : {}),
  });
  return true;
}

async function requireInstallationInWorkspace(
  ctx: any,
  installationId: Id<"app_installations">,
  workspace: string,
): Promise<Doc<"app_installations">> {
  const install = await ctx.db.get(installationId);
  if (!install) refuse("not_found", "Credential not found");
  if (install.pending_confirm_hash)
    refuse("credential_unconfirmed", "Credential is not confirmed");
  const installWorkspace = install.scope_user_id
    ? computeWorkspaceKey({ user_id: install.scope_user_id }, null)
    : install.team_id
      ? computeWorkspaceKey(
          { user_id: install.connected_by, team_id: install.team_id },
          null,
        )
      : refuse("credential_unscoped", "Credential has no workspace");
  if (installWorkspace !== workspace)
    refuse("forbidden", "Credential belongs to another workspace");
  return install;
}

export const configureConnection = mutation({
  args: {
    team_id: v.optional(v.id("teams")),
    connector_id: v.string(),
    endpoint_url: v.string(),
    read_allowlist: v.array(v.string()),
    credential_installation_id: v.optional(v.id("app_installations")),
  },
  handler: async (ctx, args) =>
    configureConnectionFor(ctx, await requireUser(ctx), args),
});

export async function configureConnectionFor(
  ctx: any,
  userId: Id<"users">,
  args: {
    team_id?: Id<"teams">;
    connector_id: string;
    endpoint_url: string;
    read_allowlist: string[];
    credential_installation_id?: Id<"app_installations">;
  },
) {
  if (!isBrokerToolName(args.connector_id))
    refuse("invalid_connector", "Invalid connector id");
  const endpointRefusal = brokerEndpointRefusal(
    args.endpoint_url,
    brokerOwnHosts(),
  );
  if (endpointRefusal) refuse("endpoint_refused", endpointRefusal);
  const workspace = await workspaceFor(ctx, userId, args.team_id);
  if (args.credential_installation_id) {
    const install = await requireInstallationInWorkspace(
      ctx,
      args.credential_installation_id,
      workspace,
    );
    const pinRefusal = brokerCredentialPinRefusal({
      provider: install.provider,
      config: (install.config ?? {}) as Record<string, string>,
      endpointUrl: args.endpoint_url,
    });
    if (pinRefusal) refuse("endpoint_not_pinned", pinRefusal);
  }
  const readAllowlist = normalizeReadAllowlist(args.read_allowlist);
  const now = Date.now();
  const existing: Doc<"mcp_broker_connections"> | null =
    (
      await ctx.db
        .query("mcp_broker_connections")
        .withIndex("by_workspace_connector", (q: any) =>
          q.eq("workspace", workspace).eq("connector_id", args.connector_id),
        )
        .take(SETTLE_BATCH)
    ).find((row: Doc<"mcp_broker_connections">) => row.state !== "revoked") ??
    null;
  const from = existing?.state ?? INITIAL_BROKER_CONNECTION_STATE;
  const next = transitionBrokerConnection(from, "configure");
  if (!next.ok) refuse(next.reason, `Cannot configure: ${next.reason}`);
  const fields = {
    endpoint_url: args.endpoint_url,
    read_allowlist: readAllowlist,
    state: next.state,
    updated_at: now,
  };
  const credential = args.credential_installation_id
    ? { credential_installation_id: args.credential_installation_id }
    : {};
  let connectionId: Id<"mcp_broker_connections">;
  if (existing) {
    connectionId = existing._id;
    await ctx.db.patch(existing._id, {
      ...fields,
      credential_installation_id: args.credential_installation_id,
    });
  } else {
    connectionId = await ctx.db.insert("mcp_broker_connections", {
      ...fields,
      ...credential,
      workspace,
      ...(args.team_id ? { team_id: args.team_id } : {}),
      user_id: userId,
      connector_id: args.connector_id,
      connected_by: userId,
      created_at: now,
    });
  }
  await recordAuthorityEvent(ctx, {
    kind: "mcp_broker_connection_configured",
    actor_user_id: userId,
    team_id: args.team_id,
    role_id: args.connector_id,
    detail: {
      before: existing
        ? {
            state: existing.state,
            endpoint_url: existing.endpoint_url,
            read_allowlist: existing.read_allowlist,
          }
        : null,
      after: {
        connection_id: connectionId,
        state: next.state,
        endpoint_url: args.endpoint_url,
        read_allowlist: readAllowlist,
      },
    },
  });
  return { connection_id: connectionId, state: next.state };
}

export type BrokerConnectionStateEvent =
  | "activate"
  | "suspend"
  | "resume"
  | "revoke"
  | "token_refresh_failed"
  | "token_refreshed";

export const setConnectionState = mutation({
  args: {
    connection_id: v.id("mcp_broker_connections"),
    event: connectionEvent,
  },
  handler: async (ctx, args) =>
    setConnectionStateFor(ctx, await requireUser(ctx), args),
});

export async function setConnectionStateFor(
  ctx: any,
  userId: Id<"users">,
  args: {
    connection_id: Id<"mcp_broker_connections">;
    event: BrokerConnectionStateEvent;
  },
) {
  const connection = await requireConnection(ctx, userId, args.connection_id);
  const next = transitionBrokerConnection(connection.state, args.event);
  if (!next.ok) refuse(next.reason, `Cannot ${args.event}: ${next.reason}`);
  const now = Date.now();
  await ctx.db.patch(connection._id, {
    state: next.state,
    updated_at: now,
    ...(next.state === "revoked" ? { revoked_at: now } : {}),
  });
  const settled = brokerConnectionServes(next.state)
    ? 0
    : await settleOpenCalls(ctx, connection._id, now);
  await recordAuthorityEvent(ctx, {
    kind: "mcp_broker_connection_state_changed",
    actor_user_id: userId,
    team_id: connection.team_id,
    role_id: connection.connector_id,
    detail: {
      before: { connection_id: connection._id, state: connection.state },
      after: {
        connection_id: connection._id,
        state: next.state,
        event: args.event,
        settled_calls: settled,
      },
    },
  });
  return { state: next.state, settled_calls: settled };
}

export const updateReadAllowlist = mutation({
  args: {
    connection_id: v.id("mcp_broker_connections"),
    read_allowlist: v.array(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    const connection = await requireConnection(ctx, userId, args.connection_id);
    if (connection.state === "revoked")
      refuse("connection_revoked", "Connection is revoked");
    const readAllowlist = normalizeReadAllowlist(args.read_allowlist);
    await ctx.db.patch(connection._id, {
      read_allowlist: readAllowlist,
      updated_at: Date.now(),
    });
    await recordAuthorityEvent(ctx, {
      kind: "mcp_broker_allowlist_changed",
      actor_user_id: userId,
      team_id: connection.team_id,
      role_id: connection.connector_id,
      detail: {
        before: {
          connection_id: connection._id,
          read_allowlist: connection.read_allowlist,
        },
        after: { connection_id: connection._id, read_allowlist: readAllowlist },
      },
    });
    return { read_allowlist: readAllowlist };
  },
});

export async function insertBrokerCall(
  ctx: any,
  input: {
    userId: Id<"users">;
    connection: Doc<"mcp_broker_connections">;
    toolName: string;
    argsJson: string;
    conversationId?: Id<"conversations">;
    capabilityId?: Id<"mcp_broker_capabilities">;
    sessionKey?: string;
    workerPermissionMode: string;
  },
) {
  const { connection } = input;
  if (!brokerConnectionServes(connection.state))
    refuse("connection_unavailable", "Connection is not active");
  if (!isBrokerToolName(input.toolName))
    refuse("invalid_tool", "Invalid tool name");
  if (new TextEncoder().encode(input.argsJson).length > MAX_ARGS_JSON_BYTES)
    refuse("args_too_large", "Arguments are too large");
  let parsed: unknown;
  try {
    parsed = JSON.parse(input.argsJson);
  } catch {
    refuse("invalid_args", "Arguments are not JSON");
  }
  const argsJson = canonicalBrokerJson(parsed);
  const admitted = admitBrokerCall({
    toolName: input.toolName,
    readAllowlist: connection.read_allowlist,
    workerPermissionMode: input.workerPermissionMode,
  });
  const callDigest = computeBrokerCallDigest({
    workspace: connection.workspace,
    connectorId: connection.connector_id,
    toolName: input.toolName,
    args: JSON.parse(argsJson),
  });
  const now = Date.now();
  const expiresAt = now + DEFAULT_BROKER_APPROVAL_TTL_MS;
  const callId: Id<"mcp_broker_calls"> = await ctx.db.insert(
    "mcp_broker_calls",
    {
      workspace: connection.workspace,
      ...(connection.team_id ? { team_id: connection.team_id } : {}),
      connection_id: connection._id,
      ...(input.conversationId
        ? { conversation_id: input.conversationId }
        : {}),
      ...(input.capabilityId ? { capability_id: input.capabilityId } : {}),
      ...(input.sessionKey ? { session_key: input.sessionKey } : {}),
      requested_by: input.userId,
      tool_name: input.toolName,
      classification: admitted.classification,
      call_digest: callDigest,
      args_json: argsJson,
      state: admitted.state,
      worker_permission_mode: input.workerPermissionMode,
      expires_at: expiresAt,
      created_at: now,
      updated_at: now,
    },
  );
  if (admitted.state === "read_allowed")
    await ctx.scheduler.runAfter(0, internal.mcpBrokerForward.forwardCall, {
      call_id: callId,
    });
  return {
    call_id: callId,
    state: admitted.state,
    classification: admitted.classification,
    call_digest: callDigest,
    expires_at: expiresAt,
  };
}

export const requestToolCall = mutation({
  args: {
    connection_id: v.id("mcp_broker_connections"),
    tool_name: v.string(),
    args_json: v.string(),
    conversation_id: v.optional(v.id("conversations")),
    worker_permission_mode: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    const connection = await requireConnection(ctx, userId, args.connection_id);
    if (args.conversation_id) {
      const conversation = await ctx.db.get(args.conversation_id);
      if (!conversation || conversation.user_id !== userId)
        refuse("forbidden", "Forbidden");
    }
    return insertBrokerCall(ctx, {
      userId,
      connection,
      toolName: args.tool_name,
      argsJson: args.args_json,
      conversationId: args.conversation_id,
      workerPermissionMode: args.worker_permission_mode,
    });
  },
});

export const decideToolCall = mutation({
  args: {
    call_id: v.id("mcp_broker_calls"),
    decision: v.union(v.literal("approve"), v.literal("deny")),
    call_digest: v.string(),
    note: v.optional(v.string()),
  },
  handler: async (ctx, args) =>
    decideToolCallFor(ctx, await requireUser(ctx), args),
});

export async function decideToolCallFor(
  ctx: any,
  userId: Id<"users">,
  args: {
    call_id: Id<"mcp_broker_calls">;
    decision: "approve" | "deny";
    call_digest: string;
    note?: string;
  },
) {
  const call: Doc<"mcp_broker_calls"> | null = await ctx.db.get(args.call_id);
  if (!call) refuse("not_found", "Call not found");
  await requireWorkspaceAccess(ctx, userId, call);
  if (call.state !== "pending_approval")
    return {
      state: call.state,
      refused: isBrokerCallSettled(call.state)
        ? "already_settled"
        : "not_pending_approval",
    };
  const now = Date.now();
  if (call.expires_at <= now) {
    await applyCallEvent(ctx, call, { type: "expire" }, now);
    return { state: "settled_expired" as const, refused: "approval_expired" };
  }
  const connection = await ctx.db.get(call.connection_id);
  if (!connection || !brokerConnectionServes(connection.state)) {
    await applyCallEvent(ctx, call, { type: "connection_revoked" }, now);
    return {
      state: "settled_denied" as const,
      refused: "connection_revoked",
    };
  }
  const storedDigestHolds = brokerCallDigestMatches(
    {
      workspace: call.workspace,
      connectorId: connection.connector_id,
      toolName: call.tool_name,
      args: JSON.parse(call.args_json),
    },
    call.call_digest,
  );
  const event: BrokerCallEvent =
    args.decision === "approve"
      ? {
          type: "approve",
          presentedDigest: args.call_digest,
          boundDigest: storedDigestHolds ? call.call_digest : "",
        }
      : { type: "deny" };
  if (args.decision === "deny" && args.call_digest !== call.call_digest)
    refuse("digest_mismatch", "The call digest does not match");
  const next = transitionBrokerCall(call.state, event);
  if (!next.ok) refuse(next.reason, `Cannot ${args.decision}: ${next.reason}`);
  const note = args.note?.slice(0, MAX_NOTE_LENGTH);
  await applyCallEvent(ctx, call, event, now, {
    decision_by: userId,
    ...(note ? { decision_note: note } : {}),
  });
  if (next.state === "approved")
    await ctx.scheduler.runAfter(0, internal.mcpBrokerForward.forwardCall, {
      call_id: call._id,
    });
  await recordAuthorityEvent(ctx, {
    kind: "mcp_broker_call_decided",
    actor_user_id: userId,
    team_id: call.team_id,
    target_user_id: call.requested_by,
    role_id: connection.connector_id,
    detail: {
      before: { call_id: call._id, state: call.state },
      after: {
        call_id: call._id,
        state: next.state,
        decision: args.decision,
        tool_name: call.tool_name,
        call_digest: call.call_digest,
      },
    },
  });
  return { state: next.state, refused: null };
}

export const expireStaleCalls = internalMutation({
  args: {},
  handler: async (ctx) => expireStaleCallsIn(ctx),
});

export async function expireStaleCallsIn(ctx: any) {
  const now = Date.now();
  let expired = 0;
  for (const state of ["pending_approval", "approved"] as const) {
    const due: Doc<"mcp_broker_calls">[] = await ctx.db
      .query("mcp_broker_calls")
      .withIndex("by_state_expires", (q: any) =>
        q.eq("state", state).lte("expires_at", now),
      )
      .take(EXPIRE_BATCH);
    for (const call of due) {
      if (await applyCallEvent(ctx, call, { type: "expire" }, now))
        expired += 1;
    }
  }
  const forwarding: Doc<"mcp_broker_calls">[] = await ctx.db
    .query("mcp_broker_calls")
    .withIndex("by_state_expires", (q: any) =>
      q.eq("state", "forwarding").lte("expires_at", now),
    )
    .take(EXPIRE_BATCH);
  for (const call of forwarding) {
    if (call.updated_at > now - BROKER_FORWARD_LEASE_MS) continue;
    if (
      await applyCallEvent(ctx, call, { type: "forward_failed" }, now, {
        error_message: "the forward did not finish in time",
      })
    )
      expired += 1;
  }
  return { expired };
}

export const claimForward = internalMutation({
  args: { call_id: v.id("mcp_broker_calls") },
  handler: async (ctx, args) => {
    const call = await ctx.db.get(args.call_id);
    if (!call) return { ok: false as const, reason: "not_found" };
    const now = Date.now();
    const connection = await ctx.db.get(call.connection_id);
    if (!connection || !brokerConnectionServes(connection.state)) {
      await applyCallEvent(ctx, call, { type: "connection_revoked" }, now);
      return { ok: false as const, reason: "connection_revoked" };
    }
    if (call.state === "approved" && call.expires_at <= now) {
      await applyCallEvent(ctx, call, { type: "expire" }, now);
      return { ok: false as const, reason: "approval_expired" };
    }
    if (
      call.state === "read_allowed" &&
      classifyBrokerTool({
        toolName: call.tool_name,
        readAllowlist: connection.read_allowlist,
      }) !== "read"
    ) {
      await applyCallEvent(ctx, call, { type: "deny_policy" }, now);
      return { ok: false as const, reason: "no_longer_allowlisted" };
    }
    const storedArgs = JSON.parse(call.args_json) as unknown;
    const digestHolds = brokerCallDigestMatches(
      {
        workspace: call.workspace,
        connectorId: connection.connector_id,
        toolName: call.tool_name,
        args: storedArgs,
      },
      call.call_digest,
    );
    if (!digestHolds) {
      await applyCallEvent(ctx, call, { type: "deny_policy" }, now);
      return { ok: false as const, reason: "digest_mismatch" };
    }
    if (
      !(await applyCallEvent(ctx, call, { type: "forward_started" }, now, {
        expires_at: now + BROKER_FORWARD_LEASE_MS,
      }))
    )
      return { ok: false as const, reason: "not_forwardable" };
    return {
      ok: true as const,
      workspace: connection.workspace,
      endpoint_url: connection.endpoint_url,
      credential_installation_id: connection.credential_installation_id,
      tool_name: call.tool_name,
      args_json: call.args_json,
    };
  },
});

export const settleForward = internalMutation({
  args: {
    call_id: v.id("mcp_broker_calls"),
    outcome: v.union(v.literal("ok"), v.literal("error")),
    error_message: v.optional(v.string()),
    result_json: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const call = await ctx.db.get(args.call_id);
    if (!call) return { ok: false };
    const message = args.error_message
      ? scrubBrokerText(args.error_message, []).slice(0, MAX_NOTE_LENGTH)
      : undefined;
    const resultJson =
      args.outcome === "ok"
        ? scrubBrokerText(args.result_json ?? "null", [])
        : undefined;
    const tooLarge =
      resultJson !== undefined &&
      new TextEncoder().encode(resultJson).length > MAX_BROKER_RESULT_BYTES;
    const succeeded = args.outcome === "ok" && !tooLarge;
    const errorMessage = tooLarge ? "upstream result is too large" : message;
    const ok = await applyCallEvent(
      ctx,
      call,
      { type: succeeded ? "forward_succeeded" : "forward_failed" },
      Date.now(),
      {
        ...(errorMessage ? { error_message: errorMessage } : {}),
        ...(succeeded ? { result_json: resultJson } : {}),
      },
    );
    return { ok };
  },
});

function callView(call: Doc<"mcp_broker_calls">) {
  return {
    _id: call._id,
    connection_id: call.connection_id,
    conversation_id: call.conversation_id,
    requested_by: call.requested_by,
    tool_name: call.tool_name,
    classification: call.classification,
    call_digest: call.call_digest,
    args_json: call.args_json,
    state: call.state,
    worker_permission_mode: call.worker_permission_mode,
    expires_at: call.expires_at,
    created_at: call.created_at,
  };
}

export const listPendingApprovals = query({
  args: { team_id: v.optional(v.id("teams")) },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    const workspace = await workspaceFor(ctx, userId, args.team_id);
    const now = Date.now();
    const calls: Doc<"mcp_broker_calls">[] = await ctx.db
      .query("mcp_broker_calls")
      .withIndex("by_workspace_state", (q: any) =>
        q.eq("workspace", workspace).eq("state", "pending_approval"),
      )
      .take(200);
    return calls.filter((call) => call.expires_at > now).map(callView);
  },
});

export const listConnections = query({
  args: { team_id: v.optional(v.id("teams")) },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    const workspace = await workspaceFor(ctx, userId, args.team_id);
    const rows: Doc<"mcp_broker_connections">[] = await ctx.db
      .query("mcp_broker_connections")
      .withIndex("by_workspace_connector", (q: any) =>
        q.eq("workspace", workspace),
      )
      .take(200);
    return rows.map((row) => ({
      _id: row._id,
      connector_id: row.connector_id,
      endpoint_url: row.endpoint_url,
      state: row.state,
      read_allowlist: row.read_allowlist,
      has_credential: Boolean(row.credential_installation_id),
      connected_by: row.connected_by,
      created_at: row.created_at,
      updated_at: row.updated_at,
      revoked_at: row.revoked_at,
    }));
  },
});
