import { describe, expect, test } from "bun:test";
import { randomSsoToken } from "@codecast/policy/sso-sign-in";
import { createPublicKey, verify as verifySignature } from "node:crypto";
import { setupTeamSso } from "../test-helpers/team-sso.testkit";
import {
  CONVEX_SITE_URL,
  SAML_IDP_SSO_URL,
  b64,
  rsaKeyPair,
  samlResponseXml,
  signXml,
} from "../test-helpers/sso-idp.testkit";
import {
  enforcedSamlTeam,
  loginParams,
  postSaml,
  samlIdp,
  samlStart,
  sp,
  startSignIn,
  withSsoSignInEnv,
} from "../test-helpers/sso-sign-in.testkit";

withSsoSignInEnv();

describe("SAML sign-in", () => {
  test("start sends a signed AuthnRequest over the redirect binding", async () => {
    const s = await enforcedSamlTeam();
    const { location, xml, requestId } = await samlStart(s);
    expect(`${location.origin}${location.pathname}`).toBe(SAML_IDP_SSO_URL);
    expect(xml).toContain(
      `AssertionConsumerServiceURL="${CONVEX_SITE_URL}/auth/sso/callback/saml"`,
    );
    expect(xml).toContain(
      `<saml:Issuer>${CONVEX_SITE_URL}/auth/sso/saml/metadata</saml:Issuer>`,
    );
    const raw = location.search.slice(1);
    const signed = raw.slice(0, raw.indexOf("&Signature="));
    const signature = Buffer.from(
      location.searchParams.get("Signature")!,
      "base64",
    );
    expect(
      verifySignature(
        "sha256",
        Buffer.from(signed),
        createPublicKey(sp.publicPem),
        signature,
      ),
    ).toBe(true);
    const [row] = await s.t.run((ctx) =>
      ctx.db.query("sso_auth_requests").collect(),
    );
    expect(row).toMatchObject({ protocol: "saml", saml_request_id: requestId });
  });

  test("a signed assertion for the request issues a grant; a replayed assertion is refused", async () => {
    const s = await enforcedSamlTeam();
    const first = await samlStart(s);
    const response = b64(
      signXml(
        samlResponseXml({ inResponseTo: first.requestId }),
        samlIdp.privatePem,
        "Assertion",
      ),
    );
    const done = await postSaml(s.t, response, first.relayState);
    expect(done.status).toBe(303);
    expect(loginParams(done).get("sso_grant")).toBeTruthy();
    expect(
      loginParams(await postSaml(s.t, response, first.relayState)).get(
        "sso_error",
      ),
    ).toBe("invalid_response");

    const second = await samlStart(s);
    const reused = b64(
      signXml(
        samlResponseXml({
          inResponseTo: second.requestId,
          responseId: "_resp2",
        }),
        samlIdp.privatePem,
        "Assertion",
      ),
    );
    expect(
      loginParams(await postSaml(s.t, reused, second.relayState)).get(
        "sso_error",
      ),
    ).toBe("assertion_replayed");
  });

  for (const [label, input, failure] of [
    [
      "an assertion for another request",
      { inResponseTo: "_other" },
      "in_response_to_mismatch",
    ],
    [
      "a wrong audience",
      { audience: "https://other.example/sp" },
      "audience_mismatch",
    ],
    [
      "a wrong recipient",
      { recipient: "https://evil.example/acs" },
      "recipient_mismatch",
    ],
    [
      "an expired assertion",
      { notOnOrAfter: Date.now() - 10 * 60_000 },
      "token_expired",
    ],
    [
      "an assertion not valid yet",
      { notBefore: Date.now() + 10 * 60_000 },
      "token_not_yet_valid",
    ],
    [
      "another issuer",
      { issuer: "https://evil.example/idp" },
      "issuer_mismatch",
    ],
    ["another domain", { email: "ada@rival.dev" }, "domain_mismatch"],
  ] as const)
    test(`${label} is refused`, async () => {
      const s = await enforcedSamlTeam();
      const { requestId, relayState } = await samlStart(s);
      const xml = samlResponseXml(
        Object.assign({ inResponseTo: requestId }, input),
      );
      const res = await postSaml(
        s.t,
        b64(signXml(xml, samlIdp.privatePem, "Assertion")),
        relayState,
      );
      expect(loginParams(res).get("sso_error")).toBe(failure);
    });

  test("an assertion signed by another key is refused", async () => {
    const s = await enforcedSamlTeam();
    const { requestId, relayState } = await samlStart(s);
    const res = await postSaml(
      s.t,
      b64(
        signXml(
          samlResponseXml({ inResponseTo: requestId }),
          rsaKeyPair().privatePem,
          "Assertion",
        ),
      ),
      relayState,
    );
    expect(loginParams(res).get("sso_error")).toBe("signature_invalid");
  });

  test("an OIDC callback cannot consume a SAML request", async () => {
    const s = await enforcedSamlTeam();
    const { relayState } = await samlStart(s);
    const res = await s.t.fetch(
      `/auth/sso/callback/oidc?state=${relayState}&code=x`,
      { method: "GET" },
    );
    expect(loginParams(res).get("sso_error")).toBe("protocol_mismatch");
  });

  test("a stored private sign-in URL is refused before the redirect", async () => {
    const s = await enforcedSamlTeam();
    await s.t.run(async (ctx) => {
      const row = await ctx.db
        .query("team_sso_configs")
        .withIndex("by_team_id", (q) => q.eq("team_id", s.team))
        .first();
      await ctx.db.patch(row!._id, { saml_sso_url: "https://10.0.0.5/sso" });
    });
    const res = await startSignIn(s.t, "ada@acme.dev", randomSsoToken());
    expect(res.status).toBe(302);
    expect(loginParams(res).get("sso_error")).toBe("idp_unreachable");
    expect(
      await s.t.run((ctx) => ctx.db.query("sso_auth_requests").collect()),
    ).toHaveLength(0);
  });

  test("the SP metadata names the entity and the callback", async () => {
    const s = await setupTeamSso();
    const res = await s.t.fetch("/auth/sso/saml/metadata", { method: "GET" });
    const xml = await res.text();
    expect(xml).toContain(
      `entityID="${CONVEX_SITE_URL}/auth/sso/saml/metadata"`,
    );
    expect(xml).toContain(
      `Location="${CONVEX_SITE_URL}/auth/sso/callback/saml"`,
    );
  });
});
