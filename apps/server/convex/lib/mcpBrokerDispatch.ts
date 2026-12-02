import type { Id } from "../_generated/dataModel";
import {
  configureConnectionFor,
  decideToolCallFor,
  setConnectionStateFor,
  type BrokerConnectionStateEvent,
} from "../mcpBroker";

type BrokerDispatchCtx = {
  db: { normalizeId: (table: any, id: string) => any };
};

function idOf<
  T extends "mcp_broker_calls" | "mcp_broker_connections" | "teams",
>(ctx: BrokerDispatchCtx, table: T, id: string, missing: string): Id<T> {
  const normalized = ctx.db.normalizeId(table, id) as Id<T> | null;
  if (!normalized) throw new Error(missing);
  return normalized;
}

export const MCP_BROKER_SIDE_EFFECTS = {
  decideMcpBrokerCall: async (
    ctx: any,
    userId: Id<"users">,
    [callId, decision, callDigest]: [string, "approve" | "deny", string],
  ) =>
    decideToolCallFor(ctx, userId, {
      call_id: idOf(ctx, "mcp_broker_calls", callId, "Call not found"),
      decision,
      call_digest: callDigest,
    }),
  setMcpBrokerConnectionState: async (
    ctx: any,
    userId: Id<"users">,
    [connectionId, event]: [string, BrokerConnectionStateEvent],
  ) =>
    setConnectionStateFor(ctx, userId, {
      connection_id: idOf(
        ctx,
        "mcp_broker_connections",
        connectionId,
        "Connection not found",
      ),
      event,
    }),
  configureMcpBrokerConnection: async (
    ctx: any,
    userId: Id<"users">,
    [input]: [
      {
        team_id?: string;
        connector_id: string;
        endpoint_url: string;
        read_allowlist: string[];
      },
    ],
  ) =>
    configureConnectionFor(ctx, userId, {
      ...(input.team_id
        ? { team_id: idOf(ctx, "teams", input.team_id, "Team not found") }
        : {}),
      connector_id: input.connector_id,
      endpoint_url: input.endpoint_url,
      read_allowlist: input.read_allowlist,
    }),
};
