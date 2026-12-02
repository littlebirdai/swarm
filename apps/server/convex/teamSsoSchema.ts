import { defineTable } from "convex/server";
import { v } from "convex/values";
import { SSO_PHASES, SSO_PROTOCOLS } from "@codecast/policy/sso-state";
import {
  SSO_SIGN_IN_FAILURES,
  SSO_SIGN_IN_STATUSES,
} from "@codecast/policy/sso-sign-in";

export const ssoPhaseValidator = v.union(
  ...SSO_PHASES.map((phase) => v.literal(phase)),
);
export const ssoProtocolValidator = v.union(
  ...SSO_PROTOCOLS.map((protocol) => v.literal(protocol)),
);

export const ssoSignInStatusValidator = v.union(
  ...SSO_SIGN_IN_STATUSES.map((status) => v.literal(status)),
);
export const ssoSignInFailureValidator = v.union(
  ...SSO_SIGN_IN_FAILURES.map((failure) => v.literal(failure)),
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
    saml_idp_entity_id: v.optional(v.string()),
    saml_sso_url: v.optional(v.string()),
    saml_signing_certs: v.optional(v.array(v.string())),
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
  sso_auth_requests: defineTable({
    team_id: v.id("teams"),
    protocol: ssoProtocolValidator,
    status: ssoSignInStatusValidator,
    state_hash: v.string(),
    binding_hash: v.string(),
    secrets_enc: v.optional(v.string()),
    saml_request_id: v.optional(v.string()),
    failure: v.optional(ssoSignInFailureValidator),
    email: v.optional(v.string()),
    subject: v.optional(v.string()),
    user_id: v.optional(v.id("users")),
    grant_hash: v.optional(v.string()),
    grant_expires_at: v.optional(v.number()),
    grant_redeemed_at: v.optional(v.number()),
    created_at: v.number(),
    expires_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_state_hash", ["state_hash"])
    .index("by_grant_hash", ["grant_hash"])
    .index("by_expires_at", ["expires_at"])
    .index("by_team_id", ["team_id"])
    .index("by_user_id", ["user_id"]),
  sso_assertion_replays: defineTable({
    team_id: v.id("teams"),
    assertion_key_hash: v.string(),
    expires_at: v.number(),
  })
    .index("by_assertion_key_hash", ["assertion_key_hash"])
    .index("by_expires_at", ["expires_at"])
    .index("by_team_id", ["team_id"]),
};
