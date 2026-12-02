import type { HttpRouter } from "convex/server";
import { api } from "../_generated/api";
import { registerCliRoute } from "./cliRoute";

export const MCP_BROKER_ROUTE_PREFIX = "/cli/mcp-broker";

const text = (value: unknown): string =>
  typeof value === "string" ? value : "";
const optionalText = (value: unknown): string | undefined =>
  typeof value === "string" && value ? value : undefined;

export function registerMcpBrokerRoutes(http: HttpRouter): void {
  registerCliRoute(http, `${MCP_BROKER_ROUTE_PREFIX}/capability`, (ctx, body) =>
    ctx.runMutation(api.mcpBrokerCapability.mintCapability, {
      api_token: text(body.api_token),
      session_id: text(body.session_id),
      team_id: optionalText(body.team_id),
      conversation_id: optionalText(body.conversation_id),
    }),
  );
  registerCliRoute(http, `${MCP_BROKER_ROUTE_PREFIX}/revoke`, (ctx, body) =>
    ctx.runMutation(api.mcpBrokerCapability.revokeCapability, {
      capability: text(body.capability),
    }),
  );
  registerCliRoute(
    http,
    `${MCP_BROKER_ROUTE_PREFIX}/connections`,
    (ctx, body) =>
      ctx.runQuery(api.mcpBrokerCapability.connectionsForCapability, {
        capability: text(body.capability),
      }),
  );
  registerCliRoute(http, `${MCP_BROKER_ROUTE_PREFIX}/tools`, (ctx, body) =>
    ctx.runAction(api.mcpBrokerCapability.toolsForCapability, {
      capability: text(body.capability),
      connector_id: text(body.connector_id),
    }),
  );
  registerCliRoute(http, `${MCP_BROKER_ROUTE_PREFIX}/call`, (ctx, body) =>
    ctx.runMutation(api.mcpBrokerCapability.callForCapability, {
      capability: text(body.capability),
      connector_id: text(body.connector_id),
      tool_name: text(body.tool_name),
      args_json: text(body.args_json),
      worker_permission_mode: optionalText(body.worker_permission_mode),
    }),
  );
  registerCliRoute(http, `${MCP_BROKER_ROUTE_PREFIX}/status`, (ctx, body) =>
    ctx.runQuery(api.mcpBrokerCapability.statusForCapability, {
      capability: text(body.capability),
      call_id: text(body.call_id),
    }),
  );
}
