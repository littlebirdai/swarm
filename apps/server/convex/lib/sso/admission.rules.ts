import { ConvexError } from "convex/values";
import type { ConvexAuthConfig } from "@convex-dev/auth/server";
import {
  evaluateSsoAdmission,
  initialTeamSsoState,
  ssoGovernsEmail,
  type SsoAdmission,
  type SsoAuthMethod,
} from "@codecast/policy/sso-state";
import type { Doc, Id } from "../../_generated/dataModel";
import {
  teamSsoClaimsByPhase,
  teamSsoStateOf,
  withLiveRecoveryAdmins,
} from "../teamSsoConfig";
import { recordAuthorityEvent } from "../authorityEvents";

export const SSO_PROVIDER_ID = "sso";
export const SSO_REQUIRED_MESSAGE =
  "Your team requires single sign-on for this email. Use Sign in with SSO.";
const SESSION_DERIVED_PROVIDERS = ["desktop-relay"];

export type SsoGrantRedemption = {
  request_id: Id<"sso_auth_requests">;
  team_id: Id<"teams">;
  email: string;
  account_id: string;
};

export type SsoAdmissionResult = SsoAdmission & {
  teamId: Id<"teams"> | null;
};

export async function ssoAdmissionFor(
  ctx: { db: any },
  input: {
    userId: Id<"users"> | null;
    emails: readonly string[];
    method: SsoAuthMethod;
    now: number;
  },
): Promise<SsoAdmissionResult> {
  const emails = [
    ...new Set(input.emails.map((e) => e.trim().toLowerCase()).filter(Boolean)),
  ];
  const claims: Doc<"team_sso_configs">[] = (
    await teamSsoClaimsByPhase(ctx, ["enforced", "recovery_bypass"])
  ).sort((a, b) => a.created_at - b.created_at);
  let fallback: SsoAdmissionResult | null = null;
  for (const email of emails) {
    for (const row of claims) {
      if (!ssoGovernsEmail(teamSsoStateOf(row), email)) continue;
      if (!input.userId) continue;
      const membership = await ctx.db
        .query("team_memberships")
        .withIndex("by_user_team", (q: any) =>
          q.eq("user_id", input.userId).eq("team_id", row.team_id),
        )
        .first();
      if (!membership) continue;
      const team = await ctx.db.get(row.team_id);
      if (!team || team.deleted_at) continue;
      const decision = evaluateSsoAdmission({
        state: await withLiveRecoveryAdmins(
          ctx,
          row.team_id,
          teamSsoStateOf(row),
        ),
        email,
        userId: String(input.userId),
        authMethod: input.method,
        now: input.now,
      });
      const result = { ...decision, teamId: row.team_id };
      if (decision.decision === "require_sso") return result;
      fallback ??= result;
    }
  }
  if (fallback) return fallback;
  return {
    ...evaluateSsoAdmission({
      state: initialTeamSsoState(0),
      email: emails[0] ?? "",
      userId: input.userId ? String(input.userId) : null,
      authMethod: input.method,
      now: input.now,
    }),
    teamId: null,
  };
}

export async function admitSignIn(
  ctx: { db: any },
  input: {
    userId: Id<"users">;
    method: SsoAuthMethod;
    extraEmails?: readonly string[];
    auditBypass: boolean;
  },
): Promise<SsoAdmissionResult> {
  const user = await ctx.db.get(input.userId);
  const emails = [
    ...(typeof user?.email === "string" ? [user.email] : []),
    ...(input.extraEmails ?? []),
  ];
  const result = await ssoAdmissionFor(ctx, {
    userId: input.userId,
    emails,
    method: input.method,
    now: Date.now(),
  });
  if (result.decision === "require_sso")
    throw new ConvexError({
      code: "sso_required",
      message: SSO_REQUIRED_MESSAGE,
    });
  if (
    input.auditBypass &&
    result.decision === "allow_recovery_bypass" &&
    result.teamId
  )
    await recordAuthorityEvent(ctx, {
      kind: "sso_recovery_bypass_sign_in",
      actor_user_id: input.userId,
      team_id: result.teamId,
      target_user_id: input.userId,
      detail: { after: { auth_method: input.method } },
    });
  return result;
}

export function ssoAuthMethodOf(
  type: string,
  providerId: string,
): SsoAuthMethod | null {
  if (providerId === SSO_PROVIDER_ID) return null;
  if (SESSION_DERIVED_PROVIDERS.includes(providerId)) return null;
  if (type === "oauth" || type === "oidc") return "oauth";
  if (type === "verification" || type === "email") return "email_code";
  if (providerId === "password") return "password";
  return "oauth";
}

type CreateOrUpdateUser = NonNullable<
  NonNullable<ConvexAuthConfig["callbacks"]>["createOrUpdateUser"]
>;

export function withSsoAdmission(
  config: ConvexAuthConfig,
  createOrUpdateUser: CreateOrUpdateUser,
  admitFromAction: (
    ctx: any,
    userId: Id<"users">,
    method: SsoAuthMethod,
  ) => Promise<void>,
): ConvexAuthConfig {
  const providers = config.providers.map((provider: any) => {
    if (provider?.type !== "credentials") return provider;
    const method = ssoAuthMethodOf(
      "credentials",
      provider.options?.id ?? provider.id,
    );
    const authorize = provider.options?.authorize;
    if (!method || typeof authorize !== "function") return provider;
    return {
      ...provider,
      options: {
        ...provider.options,
        authorize: async (params: Record<string, unknown>, ctx: any) => {
          const result = await authorize(params, ctx);
          if (result?.userId) await admitFromAction(ctx, result.userId, method);
          return result;
        },
      },
    };
  });
  return {
    ...config,
    providers,
    callbacks: {
      ...config.callbacks,
      createOrUpdateUser: async (ctx, args) => {
        const userId = await createOrUpdateUser(ctx, args);
        const method = ssoAuthMethodOf(args.type, args.provider.id);
        if (method)
          await admitSignIn(ctx, {
            userId: userId as Id<"users">,
            method,
            extraEmails:
              typeof args.profile.email === "string"
                ? [args.profile.email]
                : [],
            auditBypass: args.type === "oauth",
          });
        return userId;
      },
    },
  };
}
