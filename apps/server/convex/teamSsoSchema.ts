import { defineTable } from "convex/server";
import { v } from "convex/values";
import { SSO_PHASES, SSO_PROTOCOLS } from "@codecast/policy/sso-state";

export const ssoPhaseValidator = v.union(
  ...SSO_PHASES.map((phase) => v.literal(phase)),
);
export const ssoProtocolValidator = v.union(
  ...SSO_PROTOCOLS.map((protocol) => v.literal(protocol)),
);

export const teamSsoTables = {
  team_sso_configs: defineTable({
    team_id: v.id("teams"),
    workspace: v.string(),
    phase: ssoPhaseValidator,
    protocol: v.union(ssoProtocolValidator, v.null()),
    issuer_url: v.union(v.string(), v.null()),
    client_id: v.optional(v.string()),
    client_secret_enc: v.optional(v.string()),
    metadata_xml_sha256: v.optional(v.string()),
    domains: v.array(v.string()),
    recovery_admin_ids: v.array(v.id("users")),
    verified_at: v.optional(v.number()),
    bypass_until: v.optional(v.number()),
    updated_by: v.id("users"),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_team_id", ["team_id"])
    .index("by_workspace", ["workspace"])
    .index("by_phase", ["phase"]),
};
