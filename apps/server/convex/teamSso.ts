import { ConvexError, v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import {
  SSO_AUTH_METHODS,
  effectiveSsoPhase,
  normalizeSsoDomains,
  transitionTeamSso,
  type SsoEvent,
  type SsoEventType,
  type SsoPhase,
  type TeamSsoState,
} from "@codecast/policy/sso-state";
import {
  action,
  internalMutation,
  internalQuery,
  mutation,
  query,
} from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { requireTeamAdmin } from "./lib/access";
import { computeWorkspaceKey } from "./lib/accessKeys";
import {
  liveTeamAdminIds,
  ssoIsEnforced,
  teamSsoClaimsByPhase,
  teamSsoConfig,
  teamSsoStateOf,
  withLiveRecoveryAdmins,
} from "./lib/teamSsoConfig";
import { ssoAdmissionFor } from "./lib/sso/admission.rules";
import { encryptSsoClientSecret } from "./lib/sso/sso-secrets.effects";
import { parseSamlIdpMetadata } from "./lib/sso/saml-metadata.rules";
import { probeSsoIdp, type SsoProbeTarget } from "./lib/sso/idp-probe.effects";
import {
  recordAuthorityEvent,
  type AuthorityEventKind,
} from "./lib/authorityEvents";
import { sha256Hex } from "./lib/hash";
import { ssoProtocolValidator } from "./teamSsoSchema";

const MAX_CLIENT_SECRET = 4_000;
const MAX_METADATA_XML = 512_000;
const MAX_DOMAINS = 50;
const MAX_RECOVERY_ADMINS = 20;

const EVENT_KIND: Record<SsoEventType, AuthorityEventKind> = {
  save_draft: "sso_config_changed",
  verify_succeeded: "sso_config_changed",
  verify_failed: "sso_config_changed",
  enable_optional: "sso_enforcement_changed",
  enforce: "sso_enforcement_changed",
  disable: "sso_enforcement_changed",
  start_recovery_bypass: "sso_recovery_bypass_changed",
  end_recovery_bypass: "sso_recovery_bypass_changed",
  bypass_expired: "sso_recovery_bypass_changed",
};

const authMethodValidator = v.union(
  ...SSO_AUTH_METHODS.map((method) => v.literal(method)),
);

type ConfigRow = Doc<"team_sso_configs">;

const CLAIMING_PHASES: SsoPhase[] = [
  "draft",
  "verified",
  "optional",
  "enforced",
  "recovery_bypass",
];

const configOf = teamSsoConfig;
const stateOf = teamSsoStateOf;
const liveAdminIds = liveTeamAdminIds;
const claimsByPhase = teamSsoClaimsByPhase;

async function refuseClaimedDomains(
  ctx: any,
  teamId: Id<"teams">,
  domains: readonly string[],
): Promise<void> {
  if (domains.length === 0) return;
  for (const row of await claimsByPhase(ctx, CLAIMING_PHASES)) {
    if (row.team_id === teamId) continue;
    const owner = await ctx.db.get(row.team_id);
    if (!owner || owner.deleted_at) continue;
    const taken = domains.find((d) => row.domains.includes(d));
    if (taken)
      throw new ConvexError({
        code: "domain_claimed_by_other_team",
        message: `${taken} is claimed by another team`,
      });
  }
}

async function requireRecoveryStanding(
  ctx: any,
  teamId: Id<"teams">,
  actor: Id<"users">,
): Promise<void> {
  const state = stateOf(await configOf(ctx, teamId));
  if (!ssoIsEnforced(state, Date.now())) return;
  const live = await withLiveRecoveryAdmins(ctx, teamId, state);
  if (live.recoveryAdminIds.length === 0) return;
  if (!live.recoveryAdminIds.includes(String(actor)))
    throw new ConvexError({
      code: "not_recovery_admin",
      message: "only a recovery admin can relax enforced SSO",
    });
}

async function requireAdminUser(
  ctx: any,
  teamId: Id<"teams">,
  userId: Id<"users">,
): Promise<Id<"users">> {
  const team = await ctx.db.get(teamId);
  if (!team || team.deleted_at) throw new ConvexError({ code: "not_found" });
  await requireTeamAdmin(ctx, userId, teamId);
  return userId;
}

async function requireAdmin(
  ctx: any,
  teamId: Id<"teams">,
): Promise<Id<"users">> {
  const userId = await getAuthUserId(ctx);
  if (!userId) throw new ConvexError({ code: "unauthenticated" });
  return requireAdminUser(ctx, teamId, userId);
}

async function phaseSeenBy(
  ctx: any,
  teamId: Id<"teams">,
  viewer: Id<"users">,
  state: TeamSsoState,
): Promise<SsoPhase> {
  const phase = effectiveSsoPhase(state, Date.now());
  if (phase !== "recovery_bypass") return phase;
  const live = await withLiveRecoveryAdmins(ctx, teamId, state);
  return live.recoveryAdminIds.includes(String(viewer)) ? phase : "enforced";
}

function summary(state: TeamSsoState, hasClientSecret: boolean) {
  return {
    phase: state.phase,
    protocol: state.protocol,
    issuer_url: state.issuerUrl,
    domains: state.domains,
    recovery_admin_ids: state.recoveryAdminIds,
    verified_at: state.verifiedAt,
    bypass_until: state.bypassUntil,
    has_client_secret: hasClientSecret,
  };
}

type RowExtras = {
  client_id?: string | null;
  client_secret_enc?: string | null;
  metadata_xml_sha256?: string | null;
  saml_idp_entity_id?: string | null;
  saml_sso_url?: string | null;
  saml_signing_certs?: string[] | null;
};

const keepOrSet = (
  next: string | null | undefined,
  current: string | undefined,
): string | undefined => (next === null ? undefined : (next ?? current));

async function applyEvent(
  ctx: any,
  teamId: Id<"teams">,
  actor: Id<"users">,
  event: SsoEvent,
  extras: RowExtras = {},
): Promise<TeamSsoState> {
  const row = await configOf(ctx, teamId);
  const before = stateOf(row);
  const result = transitionTeamSso(
    event.type === "enforce"
      ? await withLiveRecoveryAdmins(ctx, teamId, before)
      : before,
    event,
  );
  if (!result.ok)
    throw new ConvexError({ code: result.refusal, message: result.detail });
  const after = result.state;
  const cleared = after.phase === "unconfigured";
  const fields = {
    phase: after.phase,
    protocol: after.protocol,
    issuer_url: after.issuerUrl,
    domains: after.domains,
    recovery_admin_ids: after.recoveryAdminIds as Id<"users">[],
    verified_at: after.verifiedAt ?? undefined,
    bypass_until: after.bypassUntil ?? undefined,
    client_id: cleared
      ? undefined
      : keepOrSet(extras.client_id, row?.client_id),
    client_secret_enc: cleared
      ? undefined
      : keepOrSet(extras.client_secret_enc, row?.client_secret_enc),
    metadata_xml_sha256: cleared
      ? undefined
      : keepOrSet(extras.metadata_xml_sha256, row?.metadata_xml_sha256),
    saml_idp_entity_id: cleared
      ? undefined
      : keepOrSet(extras.saml_idp_entity_id, row?.saml_idp_entity_id),
    saml_sso_url: cleared
      ? undefined
      : keepOrSet(extras.saml_sso_url, row?.saml_sso_url),
    saml_signing_certs: cleared
      ? undefined
      : extras.saml_signing_certs === null
        ? undefined
        : (extras.saml_signing_certs ?? row?.saml_signing_certs),
    updated_by: actor,
    updated_at: after.updatedAt,
  };
  if (row) await ctx.db.patch(row._id, fields);
  else
    await ctx.db.insert("team_sso_configs", {
      ...Object.fromEntries(
        Object.entries(fields).filter(([, value]) => value !== undefined),
      ),
      team_id: teamId,
      workspace: computeWorkspaceKey({ user_id: actor, team_id: teamId }, null),
      created_at: event.now,
    });
  await recordAuthorityEvent(ctx, {
    kind: EVENT_KIND[event.type],
    actor_user_id: actor,
    team_id: teamId,
    detail: {
      before: summary(before, !!row?.client_secret_enc),
      after: summary(after, !!fields.client_secret_enc),
    },
  });
  return after;
}

export const getTeamSsoConfig = query({
  args: { team_id: v.id("teams") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const membership = await ctx.db
      .query("team_memberships")
      .withIndex("by_user_team", (q) =>
        q.eq("user_id", userId).eq("team_id", args.team_id),
      )
      .first();
    if (!membership) return null;
    const now = Date.now();
    const row = await configOf(ctx, args.team_id);
    const admins = await liveAdminIds(ctx, args.team_id);
    const stored = stateOf(row);
    const state = {
      ...stored,
      recoveryAdminIds: stored.recoveryAdminIds.filter((id) => admins.has(id)),
    };
    const viewerIsRecoveryAdmin = state.recoveryAdminIds.includes(
      String(userId),
    );
    const livePhase = effectiveSsoPhase(state, now);
    const phase =
      livePhase === "recovery_bypass" && !viewerIsRecoveryAdmin
        ? "enforced"
        : livePhase;
    const people = async (ids: Iterable<string>) =>
      Promise.all(
        [...ids].map(async (id) => ({
          _id: id as Id<"users">,
          name: (await ctx.db.get(id as Id<"users">))?.name ?? null,
        })),
      );
    const viewerIsAdmin = membership.role === "admin";
    return {
      team_id: args.team_id,
      phase,
      protocol: state.protocol,
      issuer_url: state.issuerUrl,
      client_id: row?.client_id ?? null,
      has_client_secret: !!row?.client_secret_enc,
      metadata_xml_sha256: row?.metadata_xml_sha256 ?? null,
      domains: state.domains,
      recovery_admins: viewerIsAdmin
        ? await people(state.recoveryAdminIds)
        : [],
      verified_at: state.verifiedAt,
      bypass_until: phase === "recovery_bypass" ? state.bypassUntil : null,
      updated_at: row?.updated_at ?? null,
      viewer_is_admin: viewerIsAdmin,
      viewer_is_recovery_admin: viewerIsRecoveryAdmin,
      team_admins: viewerIsAdmin ? await people(admins) : [],
    };
  },
});

export const evaluateSignIn = internalQuery({
  args: {
    email: v.string(),
    auth_method: authMethodValidator,
    user_id: v.optional(v.id("users")),
  },
  handler: async (ctx, args) => {
    const decision = await ssoAdmissionFor(ctx, {
      userId: args.user_id ?? null,
      emails: [args.email],
      method: args.auth_method,
      now: Date.now(),
    });
    return {
      decision: decision.decision,
      effective_phase: decision.effectivePhase,
      reason: decision.reason,
    };
  },
});

export const saveDraft = mutation({
  args: {
    team_id: v.id("teams"),
    protocol: ssoProtocolValidator,
    issuer_url: v.string(),
    domains: v.array(v.string()),
    recovery_admin_ids: v.array(v.id("users")),
    client_id: v.optional(v.string()),
    client_secret: v.optional(v.string()),
    metadata_xml: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const actor = await requireAdmin(ctx, args.team_id);
    if (args.domains.length > MAX_DOMAINS)
      throw new ConvexError({
        code: "invalid_config",
        message: "too many domains",
      });
    if (args.recovery_admin_ids.length > MAX_RECOVERY_ADMINS)
      throw new ConvexError({
        code: "invalid_config",
        message: "too many recovery admins",
      });
    const admins = await liveAdminIds(ctx, args.team_id);
    const notAdmin = args.recovery_admin_ids.find(
      (id) => !admins.has(String(id)),
    );
    if (notAdmin)
      throw new ConvexError({
        code: "invalid_config",
        message: "every recovery admin must be a team admin",
      });
    const secret = args.client_secret?.trim();
    if (secret && secret.length > MAX_CLIENT_SECRET)
      throw new ConvexError({
        code: "invalid_config",
        message: "client secret too long",
      });
    if (args.metadata_xml && args.metadata_xml.length > MAX_METADATA_XML)
      throw new ConvexError({
        code: "invalid_config",
        message: "metadata too large",
      });
    const normalized = normalizeSsoDomains(args.domains);
    if (normalized.ok)
      await refuseClaimedDomains(ctx, args.team_id, normalized.domains);
    const current = await configOf(ctx, args.team_id);
    if (effectiveSsoPhase(stateOf(current), Date.now()) === "recovery_bypass")
      await requireRecoveryStanding(ctx, args.team_id, actor);
    const protocolChanged =
      !!current?.protocol && current.protocol !== args.protocol;
    const clientId =
      args.client_id !== undefined
        ? args.client_id.trim() || null
        : protocolChanged
          ? null
          : undefined;
    const clientSecretEnc = secret
      ? await encryptSsoClientSecret(secret)
      : args.client_secret !== undefined || protocolChanged
        ? null
        : undefined;
    const metadataSha = args.metadata_xml
      ? await sha256Hex(args.metadata_xml)
      : protocolChanged
        ? null
        : undefined;
    const metadata =
      args.protocol === "saml" && args.metadata_xml
        ? parseSamlIdpMetadata(args.metadata_xml)
        : null;
    if (metadata && !metadata.ok)
      throw new ConvexError({
        code: "invalid_config",
        message: `metadata: ${metadata.detail}`,
      });
    const samlFields: RowExtras = metadata?.ok
      ? {
          saml_idp_entity_id: metadata.metadata.entityId,
          saml_sso_url: metadata.metadata.ssoUrl,
          saml_signing_certs: metadata.metadata.signingCerts,
        }
      : protocolChanged
        ? {
            saml_idp_entity_id: null,
            saml_sso_url: null,
            saml_signing_certs: null,
          }
        : {};
    const state = await applyEvent(
      ctx,
      args.team_id,
      actor,
      {
        type: "save_draft",
        now: Date.now(),
        protocol: args.protocol,
        issuerUrl: args.issuer_url,
        domains: args.domains,
        recoveryAdminIds: args.recovery_admin_ids.map(String),
      },
      {
        client_id: clientId,
        client_secret_enc: clientSecretEnc,
        metadata_xml_sha256: metadataSha,
        ...samlFields,
      },
    );
    return { phase: state.phase };
  },
});

type VerificationTarget = SsoProbeTarget & { updated_at: number };

export const verificationTarget = internalQuery({
  args: { team_id: v.id("teams"), user_id: v.id("users") },
  handler: async (ctx, args): Promise<VerificationTarget | null> => {
    await requireAdminUser(ctx, args.team_id, args.user_id);
    const row = await configOf(ctx, args.team_id);
    if (!row?.protocol || !row.issuer_url) return null;
    return {
      protocol: row.protocol,
      issuer_url: row.issuer_url,
      client_id: row.client_id ?? null,
      has_client_secret: !!row.client_secret_enc,
      saml_idp_entity_id: row.saml_idp_entity_id ?? null,
      saml_sso_url: row.saml_sso_url ?? null,
      saml_signing_cert_count: row.saml_signing_certs?.length ?? 0,
      updated_at: row.updated_at,
    };
  },
});

export const recordVerificationResult = internalMutation({
  args: {
    team_id: v.id("teams"),
    user_id: v.id("users"),
    succeeded: v.boolean(),
    expected_updated_at: v.number(),
  },
  handler: async (ctx, args): Promise<{ phase: SsoPhase }> => {
    const actor = await requireAdminUser(ctx, args.team_id, args.user_id);
    const row = await configOf(ctx, args.team_id);
    if (row?.updated_at !== args.expected_updated_at)
      throw new ConvexError({
        code: "config_changed",
        message: "the configuration changed during the test; test it again",
      });
    const state = await applyEvent(ctx, args.team_id, actor, {
      type: args.succeeded ? "verify_succeeded" : "verify_failed",
      now: Date.now(),
    });
    return { phase: await phaseSeenBy(ctx, args.team_id, actor, state) };
  },
});

export const verifyConnection = action({
  args: { team_id: v.id("teams") },
  handler: async (
    ctx,
    args,
  ): Promise<{
    phase: SsoPhase;
    succeeded: boolean;
    detail: string | null;
  }> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new ConvexError({ code: "unauthenticated" });
    const target: VerificationTarget | null = await ctx.runQuery(
      internal.teamSso.verificationTarget,
      { team_id: args.team_id, user_id: userId },
    );
    if (!target)
      throw new ConvexError({
        code: "invalid_transition",
        message: "save a configuration first",
      });
    const probe = await probeSsoIdp(target);
    const result: { phase: SsoPhase } = await ctx.runMutation(
      internal.teamSso.recordVerificationResult,
      {
        team_id: args.team_id,
        user_id: userId,
        succeeded: probe.ok,
        expected_updated_at: target.updated_at,
      },
    );
    return {
      phase: result.phase,
      succeeded: probe.ok,
      detail: probe.ok ? null : probe.detail,
    };
  },
});

export const setEnforcementMode = mutation({
  args: {
    team_id: v.id("teams"),
    mode: v.union(v.literal("optional"), v.literal("enforced")),
  },
  handler: async (ctx, args) => {
    const actor = await requireAdmin(ctx, args.team_id);
    if (args.mode === "enforced")
      await refuseClaimedDomains(
        ctx,
        args.team_id,
        stateOf(await configOf(ctx, args.team_id)).domains,
      );
    else await requireRecoveryStanding(ctx, args.team_id, actor);
    const state = await applyEvent(ctx, args.team_id, actor, {
      type: args.mode === "enforced" ? "enforce" : "enable_optional",
      now: Date.now(),
    });
    return { phase: state.phase };
  },
});

export const startRecoveryBypass = mutation({
  args: { team_id: v.id("teams"), duration_ms: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const actor = await requireAdmin(ctx, args.team_id);
    const live = await withLiveRecoveryAdmins(
      ctx,
      args.team_id,
      stateOf(await configOf(ctx, args.team_id)),
    );
    const state = await applyEvent(ctx, args.team_id, actor, {
      type: "start_recovery_bypass",
      now: Date.now(),
      actorIsRecoveryAdmin: live.recoveryAdminIds.includes(String(actor)),
      durationMs: args.duration_ms,
    });
    return { phase: state.phase, bypass_until: state.bypassUntil };
  },
});

export const endRecoveryBypass = mutation({
  args: { team_id: v.id("teams") },
  handler: async (ctx, args) => {
    const actor = await requireAdmin(ctx, args.team_id);
    await requireRecoveryStanding(ctx, args.team_id, actor);
    const state = await applyEvent(ctx, args.team_id, actor, {
      type: "end_recovery_bypass",
      now: Date.now(),
    });
    return { phase: state.phase };
  },
});

export const disableSso = mutation({
  args: { team_id: v.id("teams") },
  handler: async (ctx, args) => {
    const actor = await requireAdmin(ctx, args.team_id);
    const existing = await configOf(ctx, args.team_id);
    if (!existing || existing.phase === "unconfigured")
      return { phase: "unconfigured" as const };
    await requireRecoveryStanding(ctx, args.team_id, actor);
    const state = await applyEvent(ctx, args.team_id, actor, {
      type: "disable",
      now: Date.now(),
    });
    return { phase: state.phase };
  },
});
