import { ConvexError, v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import {
  SSO_AUTH_METHODS,
  effectiveSsoPhase,
  evaluateSsoAdmission,
  initialTeamSsoState,
  ssoGovernsEmail,
  transitionTeamSso,
  type SsoEvent,
  type SsoEventType,
  type TeamSsoState,
} from "@codecast/policy/sso-state";
import { mutation, query } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import { requireTeamAdmin } from "./lib/access";
import { computeWorkspaceKey } from "./lib/accessKeys";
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

function configOf(ctx: any, teamId: Id<"teams">): Promise<ConfigRow | null> {
  return ctx.db
    .query("team_sso_configs")
    .withIndex("by_team_id", (q: any) => q.eq("team_id", teamId))
    .first();
}

function stateOf(row: ConfigRow | null): TeamSsoState {
  if (!row) return initialTeamSsoState(0);
  return {
    phase: row.phase,
    protocol: row.protocol,
    issuerUrl: row.issuer_url,
    domains: row.domains,
    recoveryAdminIds: row.recovery_admin_ids.map(String),
    verifiedAt: row.verified_at ?? null,
    bypassUntil: row.bypass_until ?? null,
    updatedAt: row.updated_at,
  };
}

async function liveAdminIds(
  ctx: any,
  teamId: Id<"teams">,
): Promise<Set<string>> {
  const memberships = await ctx.db
    .query("team_memberships")
    .withIndex("by_team_id", (q: any) => q.eq("team_id", teamId))
    .collect();
  return new Set(
    memberships
      .filter((m: Doc<"team_memberships">) => m.role === "admin")
      .map((m: Doc<"team_memberships">) => String(m.user_id)),
  );
}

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

type RowExtras = Partial<
  Pick<ConfigRow, "client_id" | "client_secret_enc" | "metadata_xml_sha256">
>;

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
    client_id: cleared ? undefined : (extras.client_id ?? row?.client_id),
    client_secret_enc: cleared
      ? undefined
      : (extras.client_secret_enc ?? row?.client_secret_enc),
    metadata_xml_sha256: cleared
      ? undefined
      : (extras.metadata_xml_sha256 ?? row?.metadata_xml_sha256),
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
    const row = await configOf(ctx, args.team_id);
    const state = await withLiveRecoveryAdmins(ctx, args.team_id, stateOf(row));
    const admins = await liveAdminIds(ctx, args.team_id);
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
      phase: effectiveSsoPhase(state, Date.now()),
      protocol: state.protocol,
      issuer_url: state.issuerUrl,
      client_id: row?.client_id ?? null,
      has_client_secret: !!row?.client_secret_enc,
      metadata_xml_sha256: row?.metadata_xml_sha256 ?? null,
      domains: state.domains,
      recovery_admins: await people(state.recoveryAdminIds),
      verified_at: state.verifiedAt,
      bypass_until:
        effectiveSsoPhase(state, Date.now()) === "recovery_bypass"
          ? state.bypassUntil
          : null,
      updated_at: row?.updated_at ?? null,
      viewer_is_admin: viewerIsAdmin,
      viewer_is_recovery_admin: state.recoveryAdminIds.includes(String(userId)),
      team_admins: viewerIsAdmin ? await people(admins) : [],
    };
  },
});

export const evaluateSignIn = query({
  args: { email: v.string(), auth_method: authMethodValidator },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    const now = Date.now();
    const rows = [
      ...(await ctx.db
        .query("team_sso_configs")
        .withIndex("by_phase", (q) => q.eq("phase", "enforced"))
        .collect()),
      ...(await ctx.db
        .query("team_sso_configs")
        .withIndex("by_phase", (q) => q.eq("phase", "recovery_bypass"))
        .collect()),
    ];
    let decision = evaluateSsoAdmission({
      state: initialTeamSsoState(0),
      email: args.email,
      userId: userId ? String(userId) : null,
      authMethod: args.auth_method,
      now,
    });
    for (const row of rows) {
      const state = stateOf(row);
      if (!ssoGovernsEmail(state, args.email)) continue;
      decision = evaluateSsoAdmission({
        state: await withLiveRecoveryAdmins(ctx, row.team_id, state),
        email: args.email,
        userId: userId ? String(userId) : null,
        authMethod: args.auth_method,
        now,
      });
      if (decision.decision === "require_sso") break;
    }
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
        client_id: args.client_id?.trim() || undefined,
        client_secret_enc: secret
          ? await encryptRefreshToken(
              secret,
              connectionKey("Enterprise SSO"),
              CLIENT_SECRET_HKDF_INFO,
            )
          : undefined,
        metadata_xml_sha256: args.metadata_xml
          ? await sha256Hex(args.metadata_xml)
          : undefined,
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
    const state = await applyEvent(ctx, args.team_id, actor, {
      type: "disable",
      now: Date.now(),
    });
    return { phase: state.phase };
  },
});
