import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { query } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import { heldKeysFor, parseWorkspaceKey } from "./lib/accessKeys";

const MAX_ROWS = 200;
const ARGS_PREVIEW_CHARS = 4_000;

async function workspaceLabels(
  ctx: any,
  keys: Iterable<string>,
): Promise<Map<string, string>> {
  const labels = new Map<string, string>();
  for (const key of keys) {
    const parsed = parseWorkspaceKey(key);
    if (!parsed) continue;
    if (parsed.type === "personal") {
      labels.set(key, "Personal");
      continue;
    }
    const team: Doc<"teams"> | null = await ctx.db.get(parsed.teamId);
    labels.set(key, team?.name ?? "Team");
  }
  return labels;
}

function endpointHost(endpointUrl: string): string {
  try {
    return new URL(endpointUrl).host;
  } catch {
    return "";
  }
}

export const listViewerConnections = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    const held = await heldKeysFor(ctx, userId);
    const labels = await workspaceLabels(ctx, held);
    const rows: Doc<"mcp_broker_connections">[] = [];
    for (const workspace of held) {
      const found: Doc<"mcp_broker_connections">[] = await ctx.db
        .query("mcp_broker_connections")
        .withIndex("by_workspace_connector", (q: any) =>
          q.eq("workspace", workspace),
        )
        .take(MAX_ROWS);
      rows.push(...found.filter((row) => row.state !== "revoked"));
    }
    return rows.slice(0, MAX_ROWS).map((row) => ({
      _id: row._id,
      client_key: `${row.workspace}|${row.connector_id}`,
      workspace: row.workspace,
      workspace_label: labels.get(row.workspace) ?? "",
      team_id: row.team_id,
      connector_id: row.connector_id,
      endpoint_host: endpointHost(row.endpoint_url),
      state: row.state,
      read_allowlist: row.read_allowlist,
      has_credential: Boolean(row.credential_installation_id),
      updated_at: row.updated_at,
    }));
  },
});

export const listViewerApprovals = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    const held = await heldKeysFor(ctx, userId);
    const labels = await workspaceLabels(ctx, held);
    const now = Date.now();
    const connections = new Map<
      Id<"mcp_broker_connections">,
      Doc<"mcp_broker_connections"> | null
    >();
    const out = [];
    for (const workspace of held) {
      const calls: Doc<"mcp_broker_calls">[] = await ctx.db
        .query("mcp_broker_calls")
        .withIndex("by_workspace_state", (q: any) =>
          q.eq("workspace", workspace).eq("state", "pending_approval"),
        )
        .take(MAX_ROWS);
      for (const call of calls) {
        if (call.expires_at <= now) continue;
        if (!connections.has(call.connection_id))
          connections.set(
            call.connection_id,
            await ctx.db.get(call.connection_id),
          );
        const connection = connections.get(call.connection_id);
        if (!connection) continue;
        out.push({
          _id: call._id,
          workspace: call.workspace,
          workspace_label: labels.get(call.workspace) ?? "",
          connection_id: call.connection_id,
          connector_id: connection.connector_id,
          endpoint_host: endpointHost(connection.endpoint_url),
          conversation_id: call.conversation_id,
          tool_name: call.tool_name,
          args_preview: call.args_json.slice(0, ARGS_PREVIEW_CHARS),
          args_truncated: call.args_json.length > ARGS_PREVIEW_CHARS,
          call_digest: call.call_digest,
          expires_at: call.expires_at,
          created_at: call.created_at,
        });
      }
    }
    return out.sort((a, b) => a.created_at - b.created_at).slice(0, MAX_ROWS);
  },
});

export const approvalArguments = query({
  args: { call_id: v.string() },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const callId = ctx.db.normalizeId("mcp_broker_calls", args.call_id);
    const call = callId ? await ctx.db.get(callId) : null;
    if (!call || call.state !== "pending_approval") return null;
    const held = await heldKeysFor(ctx, userId);
    if (!held.has(call.workspace)) return null;
    return {
      call_id: call._id,
      call_digest: call.call_digest,
      args_json: call.args_json,
    };
  },
});
