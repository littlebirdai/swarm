import { describe, expect, test } from "bun:test";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { codecastAuthConfig } from "./auth";
import { ssoAuthMethodOf, withSsoAdmission } from "./lib/sso/admission.rules";
import {
  CLIENT_SECRET,
  ISSUER,
  refusal,
  setupTeamSso,
} from "../test-helpers/team-sso.testkit";
import { fakeNetwork } from "../test-helpers/sso-idp.testkit";
import {
  REBOUND_ISSUER,
  enforcedOidcTeam,
  goodClaims,
  net,
  oidcIdp,
  rebound,
  withSsoSignInEnv,
} from "../test-helpers/sso-sign-in.testkit";

withSsoSignInEnv();

describe("sign-in admission", () => {
  const admit = (s: any, user: Id<"users">, auth_method: any) =>
    s.t.mutation(internal.ssoSignIn.admit, { user_id: user, auth_method });

  test("enforced SSO refuses every non-SSO method for a member of the domain", async () => {
    const s = await enforcedOidcTeam();
    for (const method of ["password", "oauth", "email_code", "passkey"])
      expect(await refusal(admit(s, s.mo, method))).toBe("sso_required");
    expect(await admit(s, s.mo, "sso")).toMatchObject({ decision: "allow" });
    expect(await admit(s, s.guest, "password")).toMatchObject({
      decision: "allow",
    });
    expect(await admit(s, s.eve, "password")).toMatchObject({
      decision: "allow",
    });
  });

  test("a recovery admin is admitted during a bypass and audited; other admins are not", async () => {
    const s = await enforcedOidcTeam();
    await s
      .as(s.ada)
      .mutation(api.teamSso.startRecoveryBypass, { team_id: s.team });
    expect(await admit(s, s.ada, "password")).toMatchObject({
      decision: "allow_recovery_bypass",
    });
    expect(await refusal(admit(s, s.bo, "password"))).toBe("sso_required");
    const bypassSignIns = (await s.events()).filter(
      (e) => e.kind === "sso_recovery_bypass_sign_in",
    );
    expect(bypassSignIns.map((e) => e.target_user_id)).toEqual([s.ada]);
  });

  test("one bypass sign-in through both wrappers writes one audit event", async () => {
    const s = await enforcedOidcTeam();
    await s
      .as(s.ada)
      .mutation(api.teamSso.startRecoveryBypass, { team_id: s.team });
    const callback = codecastAuthConfig().callbacks!.createOrUpdateUser!;
    const bypassEvents = async () =>
      (await s.events()).filter(
        (e) => e.kind === "sso_recovery_bypass_sign_in",
      );
    for (const [type, provider] of [
      ["credentials", "apple-native"],
      ["verification", "resend-otp-password-reset"],
    ] as const) {
      await s.t.run((ctx: any) =>
        callback(ctx, {
          existingUserId: s.ada,
          type,
          provider: { id: provider, type } as any,
          profile: { email: "ada@acme.dev", emailVerified: true },
        } as any),
      );
      expect(await bypassEvents()).toHaveLength(0);
    }
    await s.t.mutation(internal.ssoSignIn.admit, {
      user_id: s.ada,
      auth_method: "password",
    });
    expect(await bypassEvents()).toHaveLength(1);
    await s.t.run((ctx: any) =>
      callback(ctx, {
        existingUserId: s.ada,
        type: "oauth",
        provider: { id: "github", type: "oauth" } as any,
        profile: { email: "ada@acme.dev", emailVerified: true },
      } as any),
    );
    expect(
      (await bypassEvents()).map((e) => (e.detail.after as any).auth_method),
    ).toEqual(["password", "oauth"]);
  });

  test("the OAuth and email-code account callback refuses an enforced member", async () => {
    const s = await enforcedOidcTeam();
    const config = codecastAuthConfig();
    const callback = config.callbacks!.createOrUpdateUser!;
    for (const [type, provider] of [
      ["oauth", "github"],
      ["verification", "resend-otp-password-reset"],
      ["credentials", "apple-native"],
    ] as const)
      expect(
        await refusal(
          s.t.run((ctx: any) =>
            callback(ctx, {
              existingUserId: s.mo,
              type,
              provider: { id: provider, type } as any,
              profile: { email: "mo@acme.dev", emailVerified: true },
            } as any),
          ),
        ),
      ).toBe("sso_required");
    await s.t.run((ctx) =>
      ctx.db.patch(s.mo, { emailVerificationTime: 1 } as any),
    );
    const viaSso = await s.t.run((ctx: any) =>
      callback(ctx, {
        existingUserId: null,
        type: "credentials",
        provider: { id: "sso", type: "credentials" } as any,
        profile: { email: "mo@acme.dev", emailVerified: true },
      } as any),
    );
    expect(viaSso).toBe(s.mo);
  });

  test("every credentials provider but SSO and the desktop relay is admitted", async () => {
    const seen: Array<[string, string]> = [];
    const credentials = (id: string) => ({
      id: "credentials",
      type: "credentials",
      options: { id, authorize: async () => ({ userId: `user-${id}` }) },
    });
    const wrapped = withSsoAdmission(
      {
        providers: ["password", "apple-native", "desktop-relay", "sso"].map(
          credentials,
        ),
      } as any,
      async () => "user" as any,
      async (_ctx, userId, method) => {
        seen.push([String(userId), method]);
      },
    );
    for (const provider of wrapped.providers as any[])
      await provider.options.authorize({}, {});
    expect(seen).toEqual([
      ["user-password", "password"],
      ["user-apple-native", "oauth"],
    ]);
    const ids = (codecastAuthConfig().providers as any[]).map(
      (p) => p.options?.id ?? p.id,
    );
    expect(ids).toContain("sso");
    expect(ssoAuthMethodOf("oauth", "google")).toBe("oauth");
    expect(ssoAuthMethodOf("verification", "resend-otp-verify")).toBe(
      "email_code",
    );
    expect(ssoAuthMethodOf("credentials", "sso")).toBeNull();
  });

  test("a refused password sign-in surfaces the SSO error from the wrapped provider", async () => {
    const wrapped = withSsoAdmission(
      {
        providers: [
          {
            id: "credentials",
            type: "credentials",
            options: {
              id: "password",
              authorize: async () => ({ userId: "u1" }),
            },
          },
        ],
      } as any,
      async () => "user" as any,
      async () => {
        throw new Error("sso_required");
      },
    );
    await expect(
      (wrapped.providers[0] as any).options.authorize({}, {}),
    ).rejects.toThrow("sso_required");
  });
});

describe("verification and housekeeping", () => {
  test("a draft saved while the probe runs is not marked verified", async () => {
    const s = await setupTeamSso();
    await s.draft(s.ada, { client_secret: CLIENT_SECRET });
    let saved = false;
    const network = fakeNetwork(async (url) => {
      if (url.pathname.endsWith("/.well-known/openid-configuration")) {
        if (!saved) {
          saved = true;
          await s.draft(s.ada, {
            issuer_url: "https://unprobed.acme.dev/oauth2",
          });
        }
        return Response.json({
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/authorize`,
          token_endpoint: `${ISSUER}/token`,
          jwks_uri: `${ISSUER}/keys`,
        });
      }
      if (url.pathname.endsWith("/keys"))
        return Response.json({ keys: [{ kty: "RSA", n: "x", e: "AQAB" }] });
      return null;
    });
    try {
      expect(
        await refusal(
          s.as(s.ada).action(api.teamSso.verifyConnection, { team_id: s.team }),
        ),
      ).toBe("config_changed");
    } finally {
      network.restore();
    }
    expect(await s.row()).toMatchObject({
      phase: "draft",
      issuer_url: "https://unprobed.acme.dev/oauth2",
    });
    expect(
      (await s.events()).filter(
        (e) => (e.detail.after as any)?.phase === "verified",
      ),
    ).toHaveLength(0);
  });

  test("verifyConnection probes the IdP before recording the result", async () => {
    const s = await setupTeamSso();
    await s.draft(s.ada, { client_secret: CLIENT_SECRET });
    await oidcIdp({ claims: (n) => goodClaims(n), tokenRequests: [] });
    expect(
      await s
        .as(s.ada)
        .action(api.teamSso.verifyConnection, { team_id: s.team }),
    ).toEqual({ phase: "verified", succeeded: true, detail: null });
    await s.draft(s.ada, { issuer_url: REBOUND_ISSUER });
    net.current!.restore();
    await oidcIdp({ claims: (n) => goodClaims(n), tokenRequests: [] }, rebound);
    const failed = await s
      .as(s.ada)
      .action(api.teamSso.verifyConnection, { team_id: s.team });
    expect(failed).toMatchObject({ phase: "draft", succeeded: false });
    expect(
      await refusal(
        s.as(s.mo).action(api.teamSso.verifyConnection, { team_id: s.team }),
      ),
    ).toContain("team admin required");
  });

  test("a verification during a bypass shows the bypass only to a recovery admin", async () => {
    const s = await enforcedOidcTeam();
    await s
      .as(s.ada)
      .mutation(api.teamSso.startRecoveryBypass, { team_id: s.team });
    expect(await s.verify(s.bo)).toEqual({ phase: "enforced" });
    expect(await s.verify(s.ada)).toEqual({ phase: "recovery_bypass" });
  });

  test("the sweep deletes lapsed requests and replay keys and keeps live ones", async () => {
    const s = await setupTeamSso();
    const now = Date.now();
    await s.t.run(async (ctx) => {
      for (const [hash, expires] of [
        ["old", now - 2 * 60 * 60 * 1000],
        ["new", now + 60_000],
      ] as const)
        await ctx.db.insert("sso_auth_requests", {
          team_id: s.team,
          protocol: "oidc",
          status: "pending",
          state_hash: hash,
          binding_hash: hash,
          created_at: expires - 600_000,
          expires_at: expires,
          updated_at: expires - 600_000,
        });
      await ctx.db.insert("sso_assertion_replays", {
        team_id: s.team,
        assertion_key_hash: "old",
        expires_at: now - 1,
      });
      await ctx.db.insert("sso_assertion_replays", {
        team_id: s.team,
        assertion_key_hash: "new",
        expires_at: now + 60_000,
      });
    });
    expect(await s.t.mutation(internal.ssoSignIn.sweepExpired, {})).toEqual({
      requests: 1,
      replays: 1,
    });
    const left = await s.t.run(async (ctx) => ({
      requests: (await ctx.db.query("sso_auth_requests").collect()).map(
        (r) => r.state_hash,
      ),
      replays: (await ctx.db.query("sso_assertion_replays").collect()).map(
        (r) => r.assertion_key_hash,
      ),
    }));
    expect(left).toEqual({ requests: ["new"], replays: ["new"] });
  });

  test("the support delete refuses to remove the last recovery admin of an enforced team", async () => {
    const s = await enforcedOidcTeam();
    expect(
      await refusal(
        s.t.mutation(internal.accountDelete.adminDeleteAccount, {
          email: "ada@acme.dev",
        }),
      ),
    ).toContain("last SSO recovery admin");
    expect(
      await s.t.mutation(internal.accountDelete.adminDeleteAccount, {
        email: "mo@acme.dev",
      }),
    ).toMatchObject({ user_id: s.mo });
  });
});
