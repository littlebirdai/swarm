import { describe, expect, it } from "bun:test";
import {
  SSO_CLOCK_SKEW_MS,
  SSO_SIGN_IN_EVENT_TYPES,
  SSO_SIGN_IN_STATUSES,
  initialSsoSignInState,
  oidcDiscoveryRefusal,
  pkceS256Challenge,
  randomSsoToken,
  ssoEndpointRefusal,
  ssoGrantRefusal,
  transitionSsoSignIn,
  validateOidcClaims,
  validateSamlAssertion,
  wellFormedSsoToken,
  type SamlAssertionFields,
  type SsoSignInEvent,
  type SsoSignInEventType,
  type SsoSignInState,
  type SsoSignInStatus,
} from "@codecast/policy/sso-sign-in";

const NOW = 5_000_000;
const TTL = 600_000;

function stateIn(status: SsoSignInStatus): SsoSignInState {
  return { ...initialSsoSignInState("oidc", NOW - 1000, TTL), status };
}

function eventOf(type: SsoSignInEventType, now = NOW): SsoSignInEvent {
  switch (type) {
    case "callback":
      return { type, now, protocol: "oidc" };
    case "verified":
      return { type, now, email: "ada@acme.dev" };
    case "rejected":
      return { type, now, failure: "signature_invalid" };
    case "expire":
      return { type, now };
  }
}

type Outcome = SsoSignInStatus | `refused:${string}`;

const IN_TIME: Record<SsoSignInStatus, Record<SsoSignInEventType, Outcome>> = {
  pending: {
    callback: "exchanged",
    verified: "refused:invalid_transition",
    rejected: "refused:invalid_transition",
    expire: "refused:not_expired",
  },
  exchanged: {
    callback: "refused:replayed",
    verified: "completed",
    rejected: "failed",
    expire: "refused:not_expired",
  },
  completed: {
    callback: "refused:replayed",
    verified: "refused:invalid_transition",
    rejected: "refused:invalid_transition",
    expire: "refused:invalid_transition",
  },
  failed: {
    callback: "refused:replayed",
    verified: "refused:invalid_transition",
    rejected: "refused:invalid_transition",
    expire: "refused:invalid_transition",
  },
  expired: {
    callback: "refused:replayed",
    verified: "refused:invalid_transition",
    rejected: "refused:invalid_transition",
    expire: "refused:invalid_transition",
  },
};

const LAPSED: Record<SsoSignInStatus, Record<SsoSignInEventType, Outcome>> = {
  ...IN_TIME,
  pending: { ...IN_TIME.pending, callback: "expired", expire: "expired" },
  exchanged: { ...IN_TIME.exchanged, verified: "expired", expire: "expired" },
};

function outcome(state: SsoSignInState, event: SsoSignInEvent): Outcome {
  const result = transitionSsoSignIn(state, event);
  return result.ok ? result.state.status : `refused:${result.refusal}`;
}

describe("SSO sign-in transaction machine", () => {
  for (const [label, table, now] of [
    ["before the deadline", IN_TIME, NOW],
    ["after the deadline", LAPSED, NOW - 1000 + TTL],
  ] as const)
    for (const status of SSO_SIGN_IN_STATUSES)
      for (const type of SSO_SIGN_IN_EVENT_TYPES)
        it(`${status} + ${type} ${label} -> ${table[status][type]}`, () => {
          expect(outcome(stateIn(status), eventOf(type, now))).toBe(
            table[status][type],
          );
        });

  it("a callback for the other protocol fails the request", () => {
    const result = transitionSsoSignIn(stateIn("pending"), {
      type: "callback",
      now: NOW,
      protocol: "saml",
    });
    expect(result).toMatchObject({
      ok: true,
      state: { status: "failed", failure: "protocol_mismatch" },
    });
  });

  it("completion records the verified email and rejection records the reason", () => {
    const done = transitionSsoSignIn(stateIn("exchanged"), eventOf("verified"));
    expect(done).toMatchObject({ ok: true, state: { email: "ada@acme.dev" } });
    const failed = transitionSsoSignIn(
      stateIn("exchanged"),
      eventOf("rejected"),
    );
    expect(failed).toMatchObject({
      ok: true,
      state: { failure: "signature_invalid", email: null },
    });
  });
});

describe("SSO grants", () => {
  it("refuses unknown, redeemed and expired grants", () => {
    expect(ssoGrantRefusal(null, NOW)).toBe("unknown");
    expect(ssoGrantRefusal({ expiresAt: NOW + 1, redeemedAt: 1 }, NOW)).toBe(
      "redeemed",
    );
    expect(ssoGrantRefusal({ expiresAt: NOW, redeemedAt: null }, NOW)).toBe(
      "expired",
    );
    expect(
      ssoGrantRefusal({ expiresAt: NOW + 1, redeemedAt: null }, NOW),
    ).toBeNull();
  });

  it("tokens are long, URL safe and checked", () => {
    const token = randomSsoToken();
    expect(wellFormedSsoToken(token)).toBe(true);
    expect(wellFormedSsoToken("short")).toBe(false);
    expect(wellFormedSsoToken(`${token}/`)).toBe(false);
    expect(wellFormedSsoToken(42)).toBe(false);
    expect(randomSsoToken()).not.toBe(token);
  });

  it("PKCE S256 matches the RFC 7636 example", async () => {
    expect(
      await pkceS256Challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
    ).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });
});

describe("IdP endpoints", () => {
  it("accepts public https endpoints with a query", () => {
    expect(ssoEndpointRefusal("https://idp.acme.dev/authorize?p=x")).toBeNull();
  });

  for (const bad of [
    undefined,
    "",
    "http://idp.acme.dev/token",
    "https://user:pw@idp.acme.dev/token",
    "https://idp.acme.dev/token#x",
    "https://127.0.0.1/token",
    "https://10.0.0.5/token",
    "https://[::1]/token",
    "https://localhost/token",
    "https://metadata.google.internal/token",
    "https://8.8.8.8/token",
    "https://idp..acme.dev/token",
    "https://idp.acme.dev/\u0000",
    "not a url",
  ])
    it(`refuses ${JSON.stringify(bad)}`, () => {
      expect(ssoEndpointRefusal(bad)).not.toBeNull();
    });

  const doc = {
    issuer: "https://idp.acme.dev",
    authorization_endpoint: "https://idp.acme.dev/authorize",
    token_endpoint: "https://idp.acme.dev/token",
    jwks_uri: "https://idp.acme.dev/jwks",
    code_challenge_methods_supported: ["S256"],
    response_types_supported: ["code"],
  };

  it("reads a discovery document for the configured issuer", () => {
    expect(oidcDiscoveryRefusal(doc, "https://idp.acme.dev/")).toEqual({
      ok: true,
      endpoints: {
        authorizationEndpoint: doc.authorization_endpoint,
        tokenEndpoint: doc.token_endpoint,
        jwksUri: doc.jwks_uri,
      },
    });
  });

  for (const [label, patch] of [
    ["another issuer", { issuer: "https://evil.dev" }],
    ["a private JWKS", { jwks_uri: "https://169.254.169.254/jwks" }],
    ["a plain http token endpoint", { token_endpoint: "http://idp.acme.dev" }],
    ["no PKCE S256", { code_challenge_methods_supported: ["plain"] }],
    ["no code flow", { response_types_supported: ["id_token"] }],
  ] as const)
    it(`refuses a discovery document with ${label}`, () => {
      expect(oidcDiscoveryRefusal({ ...doc, ...patch }, doc.issuer).ok).toBe(
        false,
      );
    });

  it("refuses a discovery document that is not an object", () => {
    expect(oidcDiscoveryRefusal(null, doc.issuer).ok).toBe(false);
  });
});

describe("OIDC ID token claims", () => {
  const nowSec = NOW / 1000;
  const expected = {
    issuer: "https://idp.acme.dev/",
    clientId: "client-1",
    nonce: "nonce-abc",
    domains: ["acme.dev"],
    now: NOW,
  };
  const claims = {
    iss: "https://idp.acme.dev",
    aud: "client-1",
    sub: "idp-user-1",
    exp: nowSec + 300,
    iat: nowSec - 10,
    nonce: "nonce-abc",
    email: "Ada@Acme.dev",
    email_verified: true,
  };

  it("accepts a valid token and normalizes the email", () => {
    expect(validateOidcClaims(claims, expected)).toEqual({
      ok: true,
      email: "ada@acme.dev",
      subject: "idp-user-1",
    });
  });

  it("accepts a multi-audience token whose authorized party is the client", () => {
    expect(
      validateOidcClaims(
        { ...claims, aud: ["client-1", "other"], azp: "client-1" },
        expected,
      ).ok,
    ).toBe(true);
  });

  it("accepts a single-audience token whose azp is the client", () => {
    expect(
      validateOidcClaims({ ...claims, azp: "client-1" }, expected).ok,
    ).toBe(true);
  });

  const skewSec = SSO_CLOCK_SKEW_MS / 1000;
  for (const [label, patch, failure] of [
    ["a wrong issuer", { iss: "https://evil.dev" }, "issuer_mismatch"],
    ["a missing issuer", { iss: undefined }, "issuer_mismatch"],
    ["a wrong audience", { aud: "other" }, "audience_mismatch"],
    [
      "a shared audience without azp",
      { aud: ["client-1", "other"] },
      "audience_mismatch",
    ],
    ["an expired token", { exp: nowSec - skewSec }, "token_expired"],
    ["no expiry", { exp: undefined }, "token_expired"],
    [
      "a future issue time",
      { iat: nowSec + skewSec + 1 },
      "token_not_yet_valid",
    ],
    ["no issue time", { iat: undefined }, "token_not_yet_valid"],
    ["a future nbf", { nbf: nowSec + skewSec + 1 }, "token_not_yet_valid"],
    ["a replayed nonce", { nonce: "nonce-old" }, "nonce_mismatch"],
    ["no nonce", { nonce: undefined }, "nonce_mismatch"],
    ["no subject", { sub: "" }, "invalid_response"],
    ["no email", { email: undefined }, "email_missing"],
    ["a malformed email", { email: "ada" }, "email_missing"],
    ["a trailing-dot domain", { email: "ada@acme.dev." }, "email_missing"],
    ["two at signs", { email: "eve@evil.dev@acme.dev" }, "email_missing"],
    ["a repeated domain", { email: "eve@acme.dev@acme.dev" }, "email_missing"],
    ["whitespace inside", { email: "ada @acme.dev" }, "email_missing"],
    ["a control character", { email: "ada\u0000@acme.dev" }, "email_missing"],
    ["an empty local part", { email: "@acme.dev" }, "email_missing"],
    [
      "a single audience with another azp",
      { azp: "other-client" },
      "audience_mismatch",
    ],
    ["an infinite exp", { exp: Infinity }, "token_expired"],
    ["a NaN exp", { exp: NaN }, "token_expired"],
    ["a NaN iat", { iat: NaN }, "token_not_yet_valid"],
    ["a NaN nbf", { nbf: NaN }, "token_not_yet_valid"],
    ["a string nbf", { nbf: "0" }, "token_not_yet_valid"],
    ["an unverified email", { email_verified: false }, "email_unverified"],
    ["a string email_verified", { email_verified: "true" }, "email_unverified"],
    ["another domain", { email: "ada@rival.dev" }, "domain_mismatch"],
    ["a subdomain", { email: "ada@eu.acme.dev" }, "domain_mismatch"],
  ] as const)
    it(`refuses ${label}`, () => {
      expect(
        validateOidcClaims({ ...claims, ...patch } as any, expected),
      ).toMatchObject({ ok: false, failure });
    });
});

describe("SAML assertion fields", () => {
  const expected = {
    idpEntityId: "https://idp.acme.dev/saml",
    spEntityId: "https://sp.codecast.dev/auth/sso/saml/metadata",
    acsUrl: "https://sp.codecast.dev/auth/sso/callback/saml",
    requestId: "_req123",
    domains: ["acme.dev"],
    now: NOW,
  };
  const fields: SamlAssertionFields = {
    statusSuccess: true,
    responseInResponseTo: "_req123",
    responseDestination: expected.acsUrl,
    issuer: expected.idpEntityId,
    assertionId: "_a1",
    audiences: [expected.spEntityId],
    recipient: expected.acsUrl,
    confirmationInResponseTo: "_req123",
    confirmationNotOnOrAfter: NOW + 60_000,
    notBefore: NOW - 1000,
    notOnOrAfter: NOW + 60_000,
    nameId: "ada@acme.dev",
    email: "Ada@acme.dev",
  };

  it("accepts a valid assertion", () => {
    expect(validateSamlAssertion(fields, expected)).toEqual({
      ok: true,
      email: "ada@acme.dev",
      subject: "ada@acme.dev",
    });
  });

  it("falls back to the NameID when no email attribute is sent", () => {
    expect(
      validateSamlAssertion({ ...fields, email: null }, expected),
    ).toMatchObject({ ok: true, email: "ada@acme.dev" });
  });

  for (const [label, patch, failure] of [
    ["a failed status", { statusSuccess: false }, "idp_error"],
    ["a wrong issuer", { issuer: "https://evil.dev" }, "issuer_mismatch"],
    ["a wrong audience", { audiences: ["https://other"] }, "audience_mismatch"],
    [
      "a wrong recipient",
      { recipient: "https://evil.dev" },
      "recipient_mismatch",
    ],
    [
      "a wrong destination",
      { responseDestination: "https://evil.dev" },
      "recipient_mismatch",
    ],
    [
      "another request",
      { confirmationInResponseTo: "_other" },
      "in_response_to_mismatch",
    ],
    [
      "a response for another request",
      { responseInResponseTo: "_other" },
      "in_response_to_mismatch",
    ],
    [
      "an unsolicited response",
      { confirmationInResponseTo: null },
      "in_response_to_mismatch",
    ],
    [
      "a future NotBefore",
      { notBefore: NOW + SSO_CLOCK_SKEW_MS + 1 },
      "token_not_yet_valid",
    ],
    ["no NotBefore", { notBefore: null }, "token_not_yet_valid"],
    [
      "a past NotOnOrAfter",
      { notOnOrAfter: NOW - SSO_CLOCK_SKEW_MS },
      "token_expired",
    ],
    ["no NotOnOrAfter", { notOnOrAfter: null }, "token_expired"],
    ["a NaN NotOnOrAfter", { notOnOrAfter: NaN }, "token_expired"],
    ["an infinite NotOnOrAfter", { notOnOrAfter: Infinity }, "token_expired"],
    ["a NaN NotBefore", { notBefore: NaN }, "token_not_yet_valid"],
    [
      "an infinite confirmation expiry",
      { confirmationNotOnOrAfter: Infinity },
      "token_expired",
    ],
    ["a trailing-dot email", { email: "ada@acme.dev." }, "email_missing"],
    [
      "an expired confirmation",
      { confirmationNotOnOrAfter: NOW - SSO_CLOCK_SKEW_MS },
      "token_expired",
    ],
    ["no assertion ID", { assertionId: null }, "invalid_response"],
    ["no email", { email: null, nameId: "opaque-id" }, "email_missing"],
    ["another domain", { email: "ada@rival.dev" }, "domain_mismatch"],
  ] as const)
    it(`refuses ${label}`, () => {
      expect(
        validateSamlAssertion({ ...fields, ...patch } as any, expected),
      ).toMatchObject({ ok: false, failure });
    });
});
