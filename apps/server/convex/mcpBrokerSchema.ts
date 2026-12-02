import { defineTable } from "convex/server";
import { v } from "convex/values";

export const brokerConnectionState = v.union(
  v.literal("unconfigured"),
  v.literal("connected"),
  v.literal("active"),
  v.literal("suspended"),
  v.literal("revoked"),
);

export const brokerCallState = v.union(
  v.literal("received"),
  v.literal("policy_checked"),
  v.literal("read_allowed"),
  v.literal("pending_approval"),
  v.literal("approved"),
  v.literal("forwarding"),
  v.literal("settled_ok"),
  v.literal("settled_denied"),
  v.literal("settled_error"),
  v.literal("settled_expired"),
);

export const mcpBrokerTables = {
  mcp_broker_connections: defineTable({
    workspace: v.string(),
    team_id: v.optional(v.id("teams")),
    user_id: v.id("users"),
    connector_id: v.string(),
    endpoint_url: v.string(),
    state: brokerConnectionState,
    read_allowlist: v.array(v.string()),
    credential_installation_id: v.optional(v.id("app_installations")),
    connected_by: v.id("users"),
    created_at: v.number(),
    updated_at: v.number(),
    revoked_at: v.optional(v.number()),
  })
    .index("by_workspace_connector", ["workspace", "connector_id"])
    .index("by_workspace_state", ["workspace", "state"]),

  mcp_broker_calls: defineTable({
    workspace: v.string(),
    team_id: v.optional(v.id("teams")),
    connection_id: v.id("mcp_broker_connections"),
    conversation_id: v.optional(v.id("conversations")),
    requested_by: v.id("users"),
    tool_name: v.string(),
    classification: v.union(v.literal("read"), v.literal("write")),
    call_digest: v.string(),
    args_json: v.string(),
    state: brokerCallState,
    settled_reason: v.optional(v.string()),
    error_message: v.optional(v.string()),
    worker_permission_mode: v.string(),
    decision_by: v.optional(v.id("users")),
    decision_note: v.optional(v.string()),
    expires_at: v.number(),
    created_at: v.number(),
    updated_at: v.number(),
    settled_at: v.optional(v.number()),
  })
    .index("by_workspace_state", ["workspace", "state"])
    .index("by_connection_state", ["connection_id", "state"])
    .index("by_conversation_created", ["conversation_id", "created_at"])
    .index("by_state_expires", ["state", "expires_at"]),
};
