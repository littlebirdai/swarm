// Codecast's Convex Auth setup. The providers, the redirect allowlist and the
// email dedup callback all live in @platform/auth/convex — they were extracted
// from this file — so what stays here is only what is codecast's: the GitHub
// scopes and profile fields, the iOS bundle id the native Apple token is issued
// for, the relay mutation the desktop app redeems, the OTP email templates, the
// deep link schemes, and the two product hooks (view revision, welcome email).
//
// Google sign-in is offered only on a deployment that has its OAuth client
// (AUTH_GOOGLE_ID / AUTH_GOOGLE_SECRET, which @auth/core reads); without them
// the provider is never registered and signInProviders says so, so the web
// button stays hidden.
import { convexAuth, createAccount } from "@convex-dev/auth/server";
import { ConvexCredentials } from "@convex-dev/auth/providers/ConvexCredentials";
// The raw builder on purpose: this query reads only the environment, and
// ./functions would put this module, which http.ts and lib/access.ts import,
// on the wrapped builder's import graph.
import { query } from "./_generated/server";
import {
  createAuthConfig,
  makeCreateOrUpdateUser,
  type UserHooks,
} from "@platform/auth/convex";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { advanceCurrentUserViewRevision } from "./principalViewRevisions";
import { deliver } from "./emails/send";
import { passwordReset, verifyEmail } from "./emails/templates";
import {
  SSO_PROVIDER_ID,
  withSsoAdmission,
  type SsoGrantRedemption,
} from "./lib/sso/admission.rules";

/** Whether this deployment can run Google sign-in. */
export function googleSignInConfigured(): boolean {
  return !!process.env.AUTH_GOOGLE_ID && !!process.env.AUTH_GOOGLE_SECRET;
}

const userHooks: UserHooks = {
  // Convex Auth owns the raw mutation ctx in these callbacks, so they cannot
  // use our wrapped mutation builder. Keep the sole exception explicit.
  async onUserCreated(ctx, { userId, email, name }) {
    await advanceCurrentUserViewRevision(ctx.db as any, userId as any);
    // First time this person exists — greet them. Scheduled so a Resend
    // hiccup can never fail the sign-up transaction.
    if (email) {
      await ctx.scheduler.runAfter(0, internal.emails.send.sendWelcome, {
        email,
        name,
      });
    }
  },
  async onUserUpdated(ctx, { userId }) {
    await advanceCurrentUserViewRevision(ctx.db as any, userId as any);
  },
};

export const ssoProvider = ConvexCredentials({
  id: SSO_PROVIDER_ID,
  authorize: async (
    params: Record<string, unknown>,
    ctx: any,
  ): Promise<{ userId: Id<"users"> }> => {
    const redeemed: SsoGrantRedemption = await ctx.runMutation(
      internal.ssoSignIn.redeemGrant,
      {
        grant: typeof params.grant === "string" ? params.grant : "",
        binding: typeof params.binding === "string" ? params.binding : "",
      },
    );
    const created: { user: { _id: Id<"users"> } } = await createAccount(ctx, {
      provider: SSO_PROVIDER_ID,
      account: { id: redeemed.account_id },
      profile: { email: redeemed.email, emailVerified: true } as any,
      shouldLinkViaEmail: true,
    });
    await ctx.runMutation(internal.ssoSignIn.recordSsoSignIn, {
      request_id: redeemed.request_id,
      user_id: created.user._id,
    });
    return { userId: created.user._id };
  },
});

/** Codecast's auth config. A function so the env gate is testable: it reads
 *  the environment each time it runs (once, at module load, in production). */
export function codecastAuthConfig() {
  const base = createAuthConfig({
    redirect: {
      deepLinkSchemes: ["codecast://", "exp+codecast://"],
    },
    // Basic profile only (openid email profile). Mail and calendar access is
    // a separate, incremental connect (googleOAuth.ts), never part of sign-in.
    ...(googleSignInConfigured() ? { google: {} } : {}),
    github: {
      scope: "read:user user:email repo read:org",
      profile(profile: any, tokens: any) {
        return {
          id: String(profile.id),
          email: profile.email,
          name: profile.name ?? profile.login,
          image: profile.avatar_url,
          github_id: String(profile.id),
          github_username: profile.login,
          github_avatar_url: profile.avatar_url,
          github_access_token: tokens.access_token,
        };
      },
    },
    // The web redirect flow. Its Services ID credentials come from the
    // deployment env (AUTH_APPLE_ID / AUTH_APPLE_SECRET).
    apple: {},
    // The token the iOS app gets from Apple's own system sheet is issued for
    // the app bundle id, NOT the web Services ID.
    appleNative: { audience: "com.ashotp.codecast" },
    desktopRelay: { claimForDesktop: internal.cliAuth.claimForDesktop },
    password: {
      async sendOtp({ email, code, kind }) {
        await deliver(
          email,
          kind === "password-reset"
            ? passwordReset({ code, email })
            : verifyEmail({ code, email }),
          kind,
        );
      },
    },
    ...userHooks,
  });
  return withSsoAdmission(
    { ...base, providers: [...base.providers, ssoProvider] },
    makeCreateOrUpdateUser({
      verifiedCredentialProviders: ["apple-native", SSO_PROVIDER_ID],
      ...userHooks,
    }) as any,
    async (ctx, userId, method) => {
      await ctx.runMutation(internal.ssoSignIn.admit, {
        user_id: userId,
        auth_method: method,
      });
    },
  );
}

export const { auth, signIn, signOut, store, isAuthenticated } =
  convexAuth(codecastAuthConfig());

/** The optional sign-in providers this deployment offers, for the sign-in
 *  buttons. Public and unauthenticated: it names configuration, not users. */
export const signInProviders = query({
  args: {},
  handler: async (): Promise<{ google: boolean }> => ({
    google: googleSignInConfigured(),
  }),
});
