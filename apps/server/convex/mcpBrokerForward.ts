import { v } from "convex/values";
import { internalAction, internalQuery } from "./functions";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { brokerCredential, callBrokerUpstream } from "./lib/mcpBrokerUpstream";
import { brokerUpstreamTools } from "@codecast/connectors/mcp-broker-upstream";

export const installationRow = internalQuery({
  args: { installation_id: v.id("app_installations") },
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.installation_id);
    if (!row) return null;
    return {
      provider: row.provider,
      team_id: row.team_id,
      scope_user_id: row.scope_user_id,
      connected_by: row.connected_by,
      config: (row.config ?? {}) as Record<string, string>,
      pending: Boolean(row.pending_confirm_hash),
    };
  },
});

export const forwardCall = internalAction({
  args: { call_id: v.id("mcp_broker_calls") },
  handler: async (ctx, args): Promise<{ ok: boolean }> => {
    const claim: {
      ok: boolean;
      workspace?: string;
      endpoint_url?: string;
      credential_installation_id?: Id<"app_installations">;
      tool_name?: string;
      args_json?: string;
    } = await ctx.runMutation(internal.mcpBroker.claimForward, {
      call_id: args.call_id,
    });
    if (
      !claim.ok ||
      !claim.endpoint_url ||
      !claim.tool_name ||
      !claim.workspace
    )
      return { ok: false };
    const credential = await brokerCredential(
      ctx,
      claim.credential_installation_id,
      { endpointUrl: claim.endpoint_url, workspace: claim.workspace },
    );
    const reply = credential.ok
      ? await callBrokerUpstream({
          endpointUrl: claim.endpoint_url,
          method: "tools/call",
          params: {
            name: claim.tool_name,
            arguments: JSON.parse(claim.args_json ?? "null"),
          },
          id: args.call_id,
          token: credential.token,
        })
      : { ok: false as const, message: credential.error };
    await ctx.runMutation(internal.mcpBroker.settleForward, {
      call_id: args.call_id,
      ...(reply.ok
        ? { outcome: "ok" as const, result_json: JSON.stringify(reply.result) }
        : { outcome: "error" as const, error_message: reply.message }),
    });
    return { ok: reply.ok };
  },
});

export const listUpstreamTools = internalAction({
  args: { connection_id: v.id("mcp_broker_connections") },
  handler: async (
    ctx,
    args,
  ): Promise<
    | { ok: true; tools: ReturnType<typeof brokerUpstreamTools> }
    | { ok: false; error: string }
  > => {
    const connection: {
      workspace: string;
      endpoint_url: string;
      credential_installation_id?: Id<"app_installations">;
      serves: boolean;
    } | null = await ctx.runQuery(
      internal.mcpBrokerCapability.connectionForTools,
      {
        connection_id: args.connection_id,
      },
    );
    if (!connection?.serves)
      return { ok: false, error: "connection_unavailable" };
    const credential = await brokerCredential(
      ctx,
      connection.credential_installation_id,
      { endpointUrl: connection.endpoint_url, workspace: connection.workspace },
    );
    if (!credential.ok) return { ok: false, error: credential.error };
    const reply = await callBrokerUpstream({
      endpointUrl: connection.endpoint_url,
      method: "tools/list",
      params: {},
      id: `tools-${args.connection_id}`,
      token: credential.token,
    });
    return reply.ok
      ? { ok: true, tools: brokerUpstreamTools(reply.result) }
      : { ok: false, error: reply.message };
  },
});
