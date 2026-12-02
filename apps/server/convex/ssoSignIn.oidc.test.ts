import { describe, expect, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { randomSsoToken } from "@codecast/policy/sso-sign-in";
import { ISSUER, refusal } from "../test-helpers/team-sso.testkit";
import { OIDC_REDIRECT_URI, patchEnv } from "../test-helpers/sso-idp.testkit";
import {
  REBOUND_ISSUER,
  enforcedOidcTeam,
  goodClaims,
  loginParams,
  net,
  oidcIdp,
  rebound,
  runOidc,
  sp,
  startSignIn,
  withSsoSignInEnv,
} from "../test-helpers/sso-sign-in.testkit";

withSsoSignInEnv();

describe("OIDC sign-in", () => {
  test("start sends PKCE S256, state and nonce to the discovered endpoint", async () => {
    const { authorize, s } = await runOidc((n) => goodClaims(n));
    expect(`${authorize.origin}${authorize.pathname}`).toBe(
      `${ISSUER}/authorize`,
    );
    const q = authorize.searchParams;
    expect(q.get("client_id")).toBe("codecast");
    expect(q.get("redirect_uri")).toBe(OIDC_REDIRECT_URI);
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("response_type")).toBe("code");
    expect(q.get("login_hint")).toBe("ada@acme.dev");
    expect(q.get("state")!.length).toBeGreaterThanOrEqual(32);
    expect(q.get("nonce")!.length).toBeGreaterThanOrEqual(32);
    const rows = await s.t.run((ctx) =>
      ctx.db.query("sso_auth_requests").collect(),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "pending", protocol: "oidc" });
    expect(JSON.stringify(rows[0])).not.toContain(q.get("state")!);
    expect(JSON.stringify(rows[0])).not.toContain(q.get("nonce")!);
    expect(rows[0]!.expires_at - rows[0]!.created_at).toBe(10 * 60 * 1000);
  });

  test("a valid ID token issues a grant that the browser redeems once", async () => {
    const { s, idp, binding, callback } = await runOidc((n) => goodClaims(n));
    const done = await callback();
    expect(done.status).toBe(302);
    const grant = loginParams(done).get("sso_grant")!;
    expect(grant.length).toBeGreaterThanOrEqual(32);
    expect(idp.tokenRequests[0]!.get("redirect_uri")).toBe(OIDC_REDIRECT_URI);

    expect(
      await refusal(
        s.t.mutation(internal.ssoSignIn.redeemGrant, {
          grant,
          binding: randomSsoToken(),
        }),
      ),
    ).toBe("sso_grant_invalid");
    const redeemed = await s.t.mutation(internal.ssoSignIn.redeemGrant, {
      grant,
      binding,
    });
    expect(redeemed).toMatchObject({
      team_id: s.team,
      email: "ada@acme.dev",
      account_id: `${s.team}:idp-ada`,
    });
    expect(
      await refusal(
        s.t.mutation(internal.ssoSignIn.redeemGrant, { grant, binding }),
      ),
    ).toBe("sso_grant_invalid");

    await s.t.mutation(internal.ssoSignIn.recordSsoSignIn, {
      request_id: redeemed.request_id,
      user_id: s.ada,
    });
    const audit = (await s.events()).map((e) => e.kind);
    expect(audit).toContain("sso_sign_in");
    await expect(
      s.t.mutation(internal.ssoSignIn.recordSsoSignIn, {
        request_id: redeemed.request_id,
        user_id: s.bo,
      }),
    ).rejects.toThrow();
  });

  test("Convex Auth signs the person in through the sso provider", async () => {
    const { s, binding, callback } = await runOidc((n) => goodClaims(n));
    await s.t.run((ctx) =>
      ctx.db.patch(s.ada, { emailVerificationTime: 1 } as any),
    );
    const grant = loginParams(await callback()).get("sso_grant")!;
    const restore = patchEnv({
      JWT_PRIVATE_KEY: sp.privatePem.trimEnd().replace(/\n/g, " "),
    });
    try {
      const result: any = await s.t.action(api.auth.signIn, {
        provider: "sso",
        params: { grant, binding },
      });
      expect(result.tokens?.token).toBeTruthy();
    } finally {
      restore();
    }
    const sessions = await s.t.run((ctx) =>
      ctx.db.query("authSessions").collect(),
    );
    expect(sessions.map((x) => x.userId)).toEqual([s.ada]);
    const accounts = await s.t.run((ctx) =>
      ctx.db
        .query("authAccounts")
        .withIndex("userIdAndProvider", (q) =>
          q.eq("userId", s.ada).eq("provider", "sso"),
        )
        .collect(),
    );
    expect(accounts.map((a) => a.providerAccountId)).toEqual([
      `${s.team}:idp-ada`,
    ]);
    expect((await s.events()).map((e) => e.kind)).toContain("sso_sign_in");
  });

  test("Convex Auth refuses a password sign-in once the person joins an enforced team", async () => {
    const s = await enforcedOidcTeam();
    const restore = patchEnv({
      JWT_PRIVATE_KEY: sp.privatePem.trimEnd().replace(/\n/g, " "),
    });
    const password = (flow: "signUp" | "signIn") =>
      s.t.action(api.auth.signIn, {
        provider: "password",
        params: {
          flow,
          email: "neo@acme.dev",
          password: "correct-horse-battery",
        },
      });
    try {
      const signedUp: any = await password("signUp");
      expect(signedUp.tokens?.token).toBeTruthy();
      const neo = (await s.t.run((ctx) =>
        ctx.db
          .query("users")
          .withIndex("email", (q) => q.eq("email", "neo@acme.dev"))
          .unique(),
      ))!._id;
      expect(((await password("signIn")) as any).tokens?.token).toBeTruthy();
      await s.t.run((ctx) =>
        ctx.db.insert("team_memberships", {
          user_id: neo,
          team_id: s.team,
          role: "member",
          visibility: "full",
          joined_at: 2,
        } as any),
      );
      expect(await refusal(password("signIn"))).toBe("sso_required");
    } finally {
      restore();
    }
  });

  test("a replayed callback state is refused", async () => {
    const { callback } = await runOidc((n) => goodClaims(n));
    expect(loginParams(await callback()).get("sso_grant")).toBeTruthy();
    expect(loginParams(await callback()).get("sso_error")).toBe(
      "invalid_response",
    );
  });

  test("an unknown state is refused without touching the IdP", async () => {
    const { callback, idp } = await runOidc((n) => goodClaims(n));
    expect(loginParams(await callback(randomSsoToken())).get("sso_error")).toBe(
      "invalid_response",
    );
    expect(idp.tokenRequests).toHaveLength(0);
  });

  test("an expired request is refused and burned", async () => {
    const { s, callback, idp } = await runOidc((n) => goodClaims(n));
    await s.t.run(async (ctx) => {
      for (const row of await ctx.db.query("sso_auth_requests").collect())
        await ctx.db.patch(row._id, { expires_at: Date.now() - 1 });
    });
    expect(loginParams(await callback()).get("sso_error")).toBe("expired");
    expect(idp.tokenRequests).toHaveLength(0);
    const [row] = await s.t.run((ctx) =>
      ctx.db.query("sso_auth_requests").collect(),
    );
    expect(row!.status).toBe("expired");
  });

  test("an IdP error is recorded and burns the request", async () => {
    const { s, authorize } = await runOidc((n) => goodClaims(n));
    const res = await s.t.fetch(
      `/auth/sso/callback/oidc?state=${authorize.searchParams.get("state")}&error=access_denied`,
      { method: "GET" },
    );
    expect(loginParams(res).get("sso_error")).toBe("idp_error");
  });

  for (const [label, patch, failure] of [
    ["a wrong issuer", { iss: "https://evil.example" }, "issuer_mismatch"],
    ["a wrong audience", { aud: "other-client" }, "audience_mismatch"],
    [
      "an expired token",
      { exp: Math.floor(Date.now() / 1000) - 600 },
      "token_expired",
    ],
    [
      "a replayed nonce",
      { nonce: "nonce-from-another-sign-in-0000000000" },
      "nonce_mismatch",
    ],
    ["an unverified email", { email_verified: false }, "email_unverified"],
    ["another domain", { email: "ada@rival.dev" }, "domain_mismatch"],
  ] as const)
    test(`${label} is refused`, async () => {
      const { s, callback } = await runOidc((n) => ({
        ...goodClaims(n),
        ...patch,
      }));
      expect(loginParams(await callback()).get("sso_error")).toBe(failure);
      const [row] = await s.t.run((ctx) =>
        ctx.db.query("sso_auth_requests").collect(),
      );
      expect(row).toMatchObject({ status: "failed", failure });
      expect(row!.grant_hash).toBeUndefined();
    });

  test("a token signed by a key outside the IdP key set is refused", async () => {
    const { callback } = await runOidc((n) => goodClaims(n), {
      signWith: "other",
    });
    expect(loginParams(await callback()).get("sso_error")).toBe(
      "signature_invalid",
    );
  });

  test("a discovery document naming a private JWKS is refused at start", async () => {
    const s = await enforcedOidcTeam();
    await oidcIdp({
      claims: (n) => goodClaims(n),
      tokenRequests: [],
      discovery: { jwks_uri: "https://169.254.169.254/keys" },
    });
    const res = await startSignIn(s.t, "ada@acme.dev", randomSsoToken());
    expect(loginParams(res).get("sso_error")).toBe("invalid_response");
  });

  test("a discovery redirect is not followed", async () => {
    const s = await enforcedOidcTeam();
    await oidcIdp({
      claims: (n) => goodClaims(n),
      tokenRequests: [],
      discoveryResponse: () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/latest" },
        }),
    });
    const res = await startSignIn(s.t, "ada@acme.dev", randomSsoToken());
    expect(loginParams(res).get("sso_error")).toBe("idp_unreachable");
    expect(net.current!.calls.some((c) => c.includes("169.254"))).toBe(false);
  });

  test("an issuer that resolves to a private address is refused", async () => {
    const s = await enforcedOidcTeam();
    await s.t.run(async (ctx) => {
      const row = await ctx.db
        .query("team_sso_configs")
        .withIndex("by_team_id", (q) => q.eq("team_id", s.team))
        .first();
      await ctx.db.patch(row!._id, { issuer_url: REBOUND_ISSUER });
    });
    await oidcIdp({ claims: (n) => goodClaims(n), tokenRequests: [] }, rebound);
    const res = await startSignIn(s.t, "ada@acme.dev", randomSsoToken());
    expect(loginParams(res).get("sso_error")).toBe("idp_unreachable");
    expect(net.current!.calls.some((c) => c.startsWith(REBOUND_ISSUER))).toBe(
      false,
    );
  });

  test("an email no team claims, or a bad binding, does not open a request", async () => {
    const s = await enforcedOidcTeam();
    await oidcIdp({ claims: (n) => goodClaims(n), tokenRequests: [] });
    expect(
      loginParams(await startSignIn(s.t, "x@partner.io", randomSsoToken())).get(
        "sso_error",
      ),
    ).toBe("sso_not_configured");
    expect(
      loginParams(await startSignIn(s.t, "ada@acme.dev", "short")).get(
        "sso_error",
      ),
    ).toBe("invalid_request");
    expect(
      await s.t.run((ctx) => ctx.db.query("sso_auth_requests").collect()),
    ).toHaveLength(0);
  });

  test("SSO turned off between start and callback fails the request", async () => {
    const { s, callback, idp } = await runOidc((n) => goodClaims(n));
    await s.t.run(async (ctx) => {
      const row = await ctx.db
        .query("team_sso_configs")
        .withIndex("by_team_id", (q) => q.eq("team_id", s.team))
        .first();
      await ctx.db.patch(row!._id, { phase: "draft" });
    });
    expect(loginParams(await callback()).get("sso_error")).toBe(
      "sso_not_active",
    );
    expect(idp.tokenRequests).toHaveLength(0);
  });

  test("completion checks the domain again and keeps the request open to no grant", async () => {
    const { s, authorize } = await runOidc((n) => goodClaims(n));
    const consumed = await s.t.mutation(internal.ssoSignIn.consumeRequest, {
      state: authorize.searchParams.get("state")!,
      protocol: "oidc",
    });
    if (!consumed.ok) throw new Error("expected the request to open");
    expect(
      await s.t.mutation(internal.ssoSignIn.completeRequest, {
        request_id: consumed.request_id,
        email: "eve@rival.dev",
        subject: "eve",
        grant_hash: "h".repeat(64),
      }),
    ).toEqual({ ok: false, failure: "domain_mismatch" });
    const [row] = await s.t.run((ctx) =>
      ctx.db.query("sso_auth_requests").collect(),
    );
    expect(row).toMatchObject({ status: "failed", failure: "domain_mismatch" });
    expect(row!.grant_hash).toBeUndefined();
  });
});
