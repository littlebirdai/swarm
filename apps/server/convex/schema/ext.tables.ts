import { defineTable } from "convex/server";
import { v } from "convex/values";

export const extGrantStateValidator = v.union(
  v.literal("uninstalled"),
  v.literal("requested"),
  v.literal("granted"),
  v.literal("suspended"),
  v.literal("revoked"),
);

export const extTables = {
  ext_grants: defineTable({
    extension_id: v.string(),
    version_range: v.string(),
    workspace: v.string(),
    team_id: v.optional(v.id("teams")),
    user_id: v.id("users"),
    state: extGrantStateValidator,
    capabilities: v.array(v.string()),
    requested_capabilities: v.array(v.string()),
    collections: v.array(v.any()),
    requested_by: v.optional(v.id("users")),
    granted_by: v.optional(v.id("users")),
    machine_id: v.optional(v.string()),
    granted_by_machine_owner: v.optional(v.boolean()),
    created_at: v.number(),
    updated_at: v.number(),
    revoked_at: v.optional(v.number()),
  })
    .index("by_workspace_extension", ["workspace", "extension_id"])
    .index("by_workspace_state", ["workspace", "state"]),

  ext_rows: defineTable({
    extension_id: v.string(),
    collection: v.string(),
    workspace: v.string(),
    team_id: v.optional(v.id("teams")),
    user_id: v.id("users"),
    home_scope: v.optional(v.string()),
    project_id: v.optional(v.id("projects")),
    conversation_id: v.optional(v.id("conversations")),
    prefix: v.string(),
    number: v.number(),
    short_id: v.string(),
    title: v.string(),
    status: v.optional(v.string()),
    k1: v.optional(v.string()),
    k2: v.optional(v.string()),
    k3: v.optional(v.string()),
    k4: v.optional(v.string()),
    fields: v.any(),
    body: v.optional(v.string()),
    archived: v.optional(v.boolean()),
    client_key: v.optional(v.string()),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_workspace_ext_collection", [
      "workspace",
      "extension_id",
      "collection",
      "updated_at",
    ])
    .index("by_workspace_ext_k1", [
      "workspace",
      "extension_id",
      "collection",
      "k1",
    ])
    .index("by_workspace_ext_k2", [
      "workspace",
      "extension_id",
      "collection",
      "k2",
    ])
    .index("by_workspace_ext_k3", [
      "workspace",
      "extension_id",
      "collection",
      "k3",
    ])
    .index("by_workspace_ext_k4", [
      "workspace",
      "extension_id",
      "collection",
      "k4",
    ])
    .index("by_workspace_prefix_number", ["workspace", "prefix", "number"])
    .index("by_workspace_updated", ["workspace", "updated_at"])
    .index("by_workspace", ["workspace"])
    .index("by_conversation", ["conversation_id"])
    .index("by_short_id", ["short_id"])
    .index("by_workspace_user_client_key", [
      "workspace",
      "user_id",
      "client_key",
    ]),
};
