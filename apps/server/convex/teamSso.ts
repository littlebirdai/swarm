import { ConvexError, v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import {
  SSO_AUTH_METHODS,
  effectiveSsoPhase,
  evaluateSsoAdmission,
  initialTeamSsoState,
  normalizeSsoDomains,
  ssoGovernsEmail,
  transitionTeamSso,
  type SsoEvent,
  type SsoEventType,
  type SsoPhase,
  type TeamSsoState,
} from "@codecast/policy/sso-state";
import { internalQuery, mutation, query } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import { requireTeamAdmin } from "./lib/access";
import { computeWorkspaceKey } from "./lib/accessKeys";
import {
  liveTeamAdminIds,
  ssoIsEnforced,
  teamSsoConfig,
  teamSsoStateOf,
} from "./lib/teamSsoConfig";
import {
  recordAuthorityEvent,
  type AuthorityEventKind,
} from "./lib/authorityEvents";
import { sha256Hex } from "./lib/hash";
import { encryptRefreshToken } from "./googleOAuth";
import { connectionKey } from "./tokenConnectors";
import { ssoProtocolValidator } from "./teamSsoSchema";

const CLIENT_SECRET_HKDF_INFO = "codecast-team-sso-client-secret-v1";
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

async function withLiveRecoveryAdmins(
  ctx: any,
  teamId: Id<"teams">,
  state: TeamSsoState,
): Promise<TeamSsoState> {
  const admins = await liveAdminIds(ctx, teamId);
  return {
    ...state,
    recoveryAdminIds: state.recoveryAdminIds.filter((id) => admins.has(id)),
  };
}

async function claimsByPhase(
  ctx: any,
  phases: readonly SsoPhase[],
): Promise<ConfigRow[]> {
  const sets = await Promise.all(
    phases.map((phase) =>
      ctx.db
        .query("team_sso_configs")
        .withIndex("by_phase", (q: any) => q.eq("phase", phase))
        .collect(),
    ),
  );
  return sets.flat();
}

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

async function requireAdmin(
  ctx: any,
  teamId: Id<"teams">,
): Promise<Id<"users">> {
  const userId = await getAuthUserId(ctx);
  if (!userId) throw new ConvexError({ code: "unauthenticated" });
  const team = await ctx.db.get(teamId);
  if (!team || team.deleted_at) throw new ConvexError({ code: "not_found" });
  await requireTeamAdmin(ctx, userId, teamId);
  return userId;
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
    const now = Date.now();
    const claims = (
      await claimsByPhase(ctx, ["enforced", "recovery_bypass"])
    ).filter((row) => ssoGovernsEmail(stateOf(row), args.email));
    let governing: ConfigRow | null = null;
    if (args.user_id) {
      for (const row of claims.sort((x, y) => x.created_at - y.created_at)) {
        const membership = await ctx.db
          .query("team_memberships")
          .withIndex("by_user_team", (q) =>
            q.eq("user_id", args.user_id!).eq("team_id", row.team_id),
          )
          .first();
        if (membership) {
          governing = row;
          break;
        }
      }
    }
    const decision = evaluateSsoAdmission({
      state: governing
        ? await withLiveRecoveryAdmins(
            ctx,
            governing.team_id,
            stateOf(governing),
          )
        : initialTeamSsoState(0),
      email: args.email,
      userId: args.user_id ? String(args.user_id) : null,
      authMethod: args.auth_method,
      now,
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
      ? await encryptRefreshToken(
          secret,
          connectionKey("Enterprise SSO"),
          CLIENT_SECRET_HKDF_INFO,
        )
      : args.client_secret !== undefined || protocolChanged
        ? null
        : undefined;
    const metadataSha = args.metadata_xml
      ? await sha256Hex(args.metadata_xml)
      : protocolChanged
        ? null
        : undefined;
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
      },
    );
    return { phase: state.phase };
  },
});

export const recordVerification = mutation({
  args: { team_id: v.id("teams"), succeeded: v.boolean() },
  handler: async (ctx, args) => {
    const actor = await requireAdmin(ctx, args.team_id);
    const state = await applyEvent(ctx, args.team_id, actor, {
      type: args.succeeded ? "verify_succeeded" : "verify_failed",
      now: Date.now(),
    });
    return { phase: state.phase };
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
