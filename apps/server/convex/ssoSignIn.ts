import { ConvexError, v } from "convex/values";
import {
  SSO_AUTH_METHODS,
  effectiveSsoPhase,
  ssoGovernsEmail,
  type SsoPhase,
} from "@codecast/policy/sso-state";
import {
  SSO_CLOCK_SKEW_MS,
  SSO_GRANT_TTL_MS,
  SSO_SIGN_IN_RETENTION_MS,
  SSO_SIGN_IN_TTL_MS,
  initialSsoSignInState,
  ssoDomainAdmits,
  ssoGrantRefusal,
  transitionSsoSignIn,
  wellFormedSsoToken,
  type SsoSignInEvent,
  type SsoSignInFailure,
  type SsoSignInState,
} from "@codecast/policy/sso-sign-in";
import { internalMutation, internalQuery } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { sha256Hex } from "./lib/hash";
import {
  teamSsoClaimsByPhase,
  teamSsoConfig,
  teamSsoStateOf,
} from "./lib/teamSsoConfig";
import {
  admitSignIn,
  type SsoGrantRedemption,
} from "./lib/sso/admission.rules";
import { recordAuthorityEvent } from "./lib/authorityEvents";
import {
  ssoProtocolValidator,
  ssoSignInFailureValidator,
} from "./teamSsoSchema";

const SIGN_IN_PHASES: SsoPhase[] = ["optional", "enforced", "recovery_bypass"];
const SWEEP_BATCH = 200;
const MAX_ASSERTION_REPLAY_MS = 24 * 60 * 60 * 1000;

type RequestRow = Doc<"sso_auth_requests">;
type ConfigRow = Doc<"team_sso_configs">;

function signInOpen(row: ConfigRow | null, now: number): row is ConfigRow {
  return (
    !!row &&
    SIGN_IN_PHASES.includes(effectiveSsoPhase(teamSsoStateOf(row), now)) &&
    row.protocol !== null &&
    !!row.issuer_url
  );
}

async function liveTeam(ctx: any, teamId: Id<"teams">): Promise<boolean> {
  const team = await ctx.db.get(teamId);
  return !!team && !team.deleted_at;
}

function machineState(row: RequestRow): SsoSignInState {
  return {
    status: row.status,
    protocol: row.protocol,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    failure: row.failure ?? null,
    email: row.email ?? null,
    updatedAt: row.updated_at,
  };
}

async function step(
  ctx: any,
  row: RequestRow,
  event: SsoSignInEvent,
  extra: Partial<RequestRow> = {},
): Promise<SsoSignInState | null> {
  const result = transitionSsoSignIn(machineState(row), event);
  if (!result.ok) return null;
  const next = result.state;
  await ctx.db.patch(row._id, {
    status: next.status,
    updated_at: next.updatedAt,
    ...(next.failure ? { failure: next.failure } : {}),
    ...(next.email ? { email: next.email } : {}),
    ...extra,
  });
  return next;
}

export const signInTargetForEmail = internalQuery({
  args: { email: v.string() },
  handler: async (ctx, args) => {
    const now = Date.now();
    const email = args.email.trim().toLowerCase();
    for (const row of await teamSsoClaimsByPhase(ctx, SIGN_IN_PHASES)) {
      if (!signInOpen(row, now)) continue;
      if (!ssoGovernsEmail(teamSsoStateOf(row), email)) continue;
      if (!(await liveTeam(ctx, row.team_id))) continue;
      return {
        team_id: row.team_id,
        protocol: row.protocol!,
        issuer_url: row.issuer_url!,
        client_id: row.client_id ?? null,
        has_client_secret: !!row.client_secret_enc,
        saml_sso_url: row.saml_sso_url ?? null,
      };
    }
    return null;
  },
});

export const openRequest = internalMutation({
  args: {
    team_id: v.id("teams"),
    protocol: ssoProtocolValidator,
    state_hash: v.string(),
    binding_hash: v.string(),
    secrets_enc: v.optional(v.string()),
    saml_request_id: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    const config = await teamSsoConfig(ctx, args.team_id);
    if (!signInOpen(config, now) || config.protocol !== args.protocol)
      throw new ConvexError({ code: "sso_not_active" });
    const initial = initialSsoSignInState(
      args.protocol,
      now,
      SSO_SIGN_IN_TTL_MS,
    );
    return ctx.db.insert("sso_auth_requests", {
      team_id: args.team_id,
      protocol: args.protocol,
      status: initial.status,
      state_hash: args.state_hash,
      binding_hash: args.binding_hash,
      ...(args.secrets_enc ? { secrets_enc: args.secrets_enc } : {}),
      ...(args.saml_request_id
        ? { saml_request_id: args.saml_request_id }
        : {}),
      created_at: initial.createdAt,
      expires_at: initial.expiresAt,
      updated_at: now,
    });
  },
});

export const consumeRequest = internalMutation({
  args: { state: v.string(), protocol: ssoProtocolValidator },
  handler: async (ctx, args) => {
    if (!wellFormedSsoToken(args.state))
      return { ok: false as const, failure: "invalid_response" as const };
    const stateHash = await sha256Hex(args.state);
    const row = await ctx.db
      .query("sso_auth_requests")
      .withIndex("by_state_hash", (q) => q.eq("state_hash", stateHash))
      .unique();
    if (!row)
      return { ok: false as const, failure: "invalid_response" as const };
    const now = Date.now();
    const next = await step(ctx, row, {
      type: "callback",
      now,
      protocol: args.protocol,
    });
    if (!next)
      return { ok: false as const, failure: "invalid_response" as const };
    if (next.status !== "exchanged")
      return {
        ok: false as const,
        failure: next.failure ?? "invalid_response",
      };
    const config = await teamSsoConfig(ctx, row.team_id);
    if (
      !signInOpen(config, now) ||
      config.protocol !== args.protocol ||
      !(await liveTeam(ctx, row.team_id))
    ) {
      await step(
        ctx,
        { ...row, status: "exchanged" },
        { type: "rejected", now, failure: "sso_not_active" },
      );
      return { ok: false as const, failure: "sso_not_active" as const };
    }
    return {
      ok: true as const,
      request_id: row._id,
      team_id: row.team_id,
      secrets_enc: row.secrets_enc ?? null,
      saml_request_id: row.saml_request_id ?? null,
      issuer_url: config.issuer_url!,
      client_id: config.client_id ?? null,
      client_secret_enc: config.client_secret_enc ?? null,
      saml_idp_entity_id: config.saml_idp_entity_id ?? null,
      saml_signing_certs: config.saml_signing_certs ?? [],
      domains: config.domains,
    };
  },
});

export const rejectRequest = internalMutation({
  args: {
    request_id: v.id("sso_auth_requests"),
    failure: ssoSignInFailureValidator,
  },
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.request_id);
    if (!row) return null;
    const next = await step(ctx, row, {
      type: "rejected",
      now: Date.now(),
      failure: args.failure,
    });
    return next?.status ?? row.status;
  },
});

export const completeRequest = internalMutation({
  args: {
    request_id: v.id("sso_auth_requests"),
    email: v.string(),
    subject: v.string(),
    grant_hash: v.string(),
    assertion_id: v.optional(v.string()),
    assertion_expires_at: v.optional(v.number()),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{ ok: true } | { ok: false; failure: SsoSignInFailure }> => {
    const row = await ctx.db.get(args.request_id);
    if (!row || row.status !== "exchanged")
      return { ok: false, failure: "invalid_response" };
    const now = Date.now();
    const reject = async (failure: SsoSignInFailure) => {
      await step(ctx, row, { type: "rejected", now, failure });
      return { ok: false as const, failure };
    };
    const config = await teamSsoConfig(ctx, row.team_id);
    if (!signInOpen(config, now) || config.protocol !== row.protocol)
      return reject("sso_not_active");
    if (!ssoDomainAdmits(config.domains, args.email))
      return reject("domain_mismatch");
    if (row.protocol === "saml") {
      if (!args.assertion_id) return reject("invalid_response");
      const key = await sha256Hex(`${row.team_id}:${args.assertion_id}`);
      const seen = await ctx.db
        .query("sso_assertion_replays")
        .withIndex("by_assertion_key_hash", (q) =>
          q.eq("assertion_key_hash", key),
        )
        .first();
      if (seen) return reject("assertion_replayed");
      const until = Math.min(
        (args.assertion_expires_at ?? now) + SSO_CLOCK_SKEW_MS,
        now + MAX_ASSERTION_REPLAY_MS,
      );
      await ctx.db.insert("sso_assertion_replays", {
        team_id: row.team_id,
        assertion_key_hash: key,
        expires_at: Math.max(until, now + SSO_CLOCK_SKEW_MS),
      });
    }
    const next = await step(
      ctx,
      row,
      { type: "verified", now, email: args.email },
      {
        subject: args.subject,
        grant_hash: args.grant_hash,
        grant_expires_at: now + SSO_GRANT_TTL_MS,
      },
    );
    if (next?.status !== "completed")
      return { ok: false, failure: next?.failure ?? "expired" };
    return { ok: true };
  },
});

export const redeemGrant = internalMutation({
  args: { grant: v.string(), binding: v.string() },
  handler: async (ctx, args): Promise<SsoGrantRedemption> => {
    const invalid = () =>
      new ConvexError({
        code: "sso_grant_invalid",
        message: "This single sign-on link is not valid. Start again.",
      });
    if (!wellFormedSsoToken(args.grant) || !wellFormedSsoToken(args.binding))
      throw invalid();
    const grantHash = await sha256Hex(args.grant);
    const row = await ctx.db
      .query("sso_auth_requests")
      .withIndex("by_grant_hash", (q) => q.eq("grant_hash", grantHash))
      .unique();
    const now = Date.now();
    if (
      !row ||
      row.status !== "completed" ||
      !row.email ||
      !row.subject ||
      row.binding_hash !== (await sha256Hex(args.binding)) ||
      ssoGrantRefusal(
        row.grant_expires_at === undefined
          ? null
          : {
              expiresAt: row.grant_expires_at,
              redeemedAt: row.grant_redeemed_at ?? null,
            },
        now,
      ) !== null
    )
      throw invalid();
    const config = await teamSsoConfig(ctx, row.team_id);
    if (
      !signInOpen(config, now) ||
      !ssoDomainAdmits(config.domains, row.email) ||
      !(await liveTeam(ctx, row.team_id))
    )
      throw invalid();
    await ctx.db.patch(row._id, { grant_redeemed_at: now, updated_at: now });
    return {
      request_id: row._id,
      team_id: row.team_id,
      email: row.email,
      account_id: `${row.team_id}:${row.subject}`,
    };
  },
});

export const recordSsoSignIn = internalMutation({
  args: {
    request_id: v.id("sso_auth_requests"),
    user_id: v.id("users"),
  },
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.request_id);
    if (!row) throw new ConvexError({ code: "sso_grant_invalid" });
    const user = await ctx.db.get(args.user_id);
    if (
      !user ||
      typeof user.email !== "string" ||
      user.email.trim().toLowerCase() !== row.email
    )
      throw new ConvexError({
        code: "sso_account_mismatch",
        message: "The single sign-on email does not match this account.",
      });
    await ctx.db.patch(row._id, { user_id: args.user_id });
    await recordAuthorityEvent(ctx, {
      kind: "sso_sign_in",
      actor_user_id: args.user_id,
      team_id: row.team_id,
      target_user_id: args.user_id,
      detail: { after: { protocol: row.protocol } },
    });
  },
});

export const admit = internalMutation({
  args: {
    user_id: v.id("users"),
    auth_method: v.union(...SSO_AUTH_METHODS.map((m) => v.literal(m))),
  },
  handler: async (ctx, args) => {
    const result = await admitSignIn(ctx, {
      userId: args.user_id,
      method: args.auth_method,
      auditBypass: true,
    });
    return { decision: result.decision, reason: result.reason };
  },
});

export const sweepExpired = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const requests = await ctx.db
      .query("sso_auth_requests")
      .withIndex("by_expires_at", (q) =>
        q.lt("expires_at", now - SSO_SIGN_IN_RETENTION_MS),
      )
      .take(SWEEP_BATCH);
    for (const row of requests) await ctx.db.delete(row._id);
    const replays = await ctx.db
      .query("sso_assertion_replays")
      .withIndex("by_expires_at", (q) => q.lt("expires_at", now))
      .take(SWEEP_BATCH);
    for (const row of replays) await ctx.db.delete(row._id);
    if (requests.length === SWEEP_BATCH || replays.length === SWEEP_BATCH)
      await ctx.scheduler.runAfter(0, internal.ssoSignIn.sweepExpired, {});
    return { requests: requests.length, replays: replays.length };
  },
});
