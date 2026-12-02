import {
  internalHostRefusal,
  isIpLiteral,
} from "@codecast/network/internalHost";
import { emailDomain, type SsoProtocol } from "./sso-state";

export const SSO_SIGN_IN_TTL_MS = 10 * 60 * 1000;
export const SSO_GRANT_TTL_MS = 2 * 60 * 1000;
export const SSO_CLOCK_SKEW_MS = 2 * 60 * 1000;
export const SSO_SIGN_IN_RETENTION_MS = 60 * 60 * 1000;
export const SSO_TOKEN_MIN_LENGTH = 32;

export const SSO_SIGN_IN_STATUSES = [
  "pending",
  "exchanged",
  "completed",
  "failed",
  "expired",
] as const;
export type SsoSignInStatus = (typeof SSO_SIGN_IN_STATUSES)[number];

export const SSO_SIGN_IN_EVENT_TYPES = [
  "callback",
  "verified",
  "rejected",
  "expire",
] as const;
export type SsoSignInEventType = (typeof SSO_SIGN_IN_EVENT_TYPES)[number];

export const SSO_SIGN_IN_FAILURES = [
  "expired",
  "protocol_mismatch",
  "idp_error",
  "idp_unreachable",
  "invalid_response",
  "signature_invalid",
  "issuer_mismatch",
  "audience_mismatch",
  "recipient_mismatch",
  "token_expired",
  "token_not_yet_valid",
  "nonce_mismatch",
  "in_response_to_mismatch",
  "assertion_replayed",
  "email_missing",
  "email_unverified",
  "domain_mismatch",
  "sso_not_active",
  "not_team_member",
] as const;
export type SsoSignInFailure = (typeof SSO_SIGN_IN_FAILURES)[number];

export type SsoSignInState = {
  status: SsoSignInStatus;
  protocol: SsoProtocol;
  createdAt: number;
  expiresAt: number;
  failure: SsoSignInFailure | null;
  email: string | null;
  updatedAt: number;
};

export type SsoSignInEvent =
  | { type: "callback"; now: number; protocol: SsoProtocol }
  | { type: "verified"; now: number; email: string }
  | { type: "rejected"; now: number; failure: SsoSignInFailure }
  | { type: "expire"; now: number };

export type SsoSignInRefusal =
  | "replayed"
  | "not_expired"
  | "invalid_transition";

export type SsoSignInTransition =
  | { ok: true; state: SsoSignInState }
  | { ok: false; refusal: SsoSignInRefusal; detail: string };

export function initialSsoSignInState(
  protocol: SsoProtocol,
  now: number,
  ttlMs = SSO_SIGN_IN_TTL_MS,
): SsoSignInState {
  return {
    status: "pending",
    protocol,
    createdAt: now,
    expiresAt: now + ttlMs,
    failure: null,
    email: null,
    updatedAt: now,
  };
}

const TERMINAL: readonly SsoSignInStatus[] = ["completed", "failed", "expired"];

export function isTerminalSsoSignIn(status: SsoSignInStatus): boolean {
  return TERMINAL.includes(status);
}

export function transitionSsoSignIn(
  state: SsoSignInState,
  event: SsoSignInEvent,
): SsoSignInTransition {
  const { now } = event;
  const at = (patch: Partial<SsoSignInState>): SsoSignInTransition => ({
    ok: true,
    state: { ...state, ...patch, updatedAt: now },
  });
  const refuse = (
    refusal: SsoSignInRefusal,
    detail: string,
  ): SsoSignInTransition => ({ ok: false, refusal, detail });
  const lapsed = now >= state.expiresAt;

  if (isTerminalSsoSignIn(state.status))
    return event.type === "callback"
      ? refuse("replayed", "this sign-in request was already used")
      : refuse(
          "invalid_transition",
          `${event.type} is not allowed while ${state.status}`,
        );

  switch (event.type) {
    case "callback":
      if (state.status !== "pending")
        return refuse("replayed", "this sign-in request was already used");
      if (lapsed) return at({ status: "expired", failure: "expired" });
      if (event.protocol !== state.protocol)
        return at({ status: "failed", failure: "protocol_mismatch" });
      return at({ status: "exchanged" });
    case "verified":
      if (state.status !== "exchanged")
        return refuse(
          "invalid_transition",
          "verified is allowed only after the callback",
        );
      if (lapsed) return at({ status: "expired", failure: "expired" });
      return at({ status: "completed", email: event.email });
    case "rejected":
      if (state.status !== "exchanged")
        return refuse(
          "invalid_transition",
          "rejected is allowed only after the callback",
        );
      return at({ status: "failed", failure: event.failure });
    case "expire":
      if (!lapsed)
        return refuse("not_expired", "the sign-in request is still open");
      return at({ status: "expired", failure: "expired" });
  }
}

export type SsoGrantState = {
  expiresAt: number;
  redeemedAt: number | null;
};

export function ssoGrantRefusal(
  grant: SsoGrantState | null,
  now: number,
): "unknown" | "redeemed" | "expired" | null {
  if (!grant) return "unknown";
  if (grant.redeemedAt !== null) return "redeemed";
  if (now >= grant.expiresAt) return "expired";
  return null;
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export function ssoEndpointRefusal(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw) return "endpoint is missing";
  if (CONTROL_CHARS.test(raw))
    return "endpoint must not contain control characters";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "endpoint is not a URL";
  }
  if (url.protocol !== "https:") return "endpoint must use https";
  if (url.username || url.password)
    return "endpoint must not carry credentials";
  if (url.hash || raw.includes("#"))
    return "endpoint must not carry a fragment";
  if (/\.\.|\.$/.test(url.hostname))
    return "endpoint host must not end in or repeat dots";
  const internal = internalHostRefusal(url.toString());
  if (internal) return internal;
  if (isIpLiteral(url.hostname.replace(/^\[|\]$/g, "")))
    return "endpoint must name a host, not an IP address";
  return null;
}

export function sameIssuer(a: string, b: string): boolean {
  const trim = (s: string) => s.trim().replace(/\/+$/, "");
  return trim(a) === trim(b);
}

export type OidcEndpoints = {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
};

export function oidcDiscoveryRefusal(
  doc: unknown,
  issuer: string,
): { ok: true; endpoints: OidcEndpoints } | { ok: false; detail: string } {
  if (!doc || typeof doc !== "object")
    return { ok: false, detail: "discovery document is not an object" };
  const d = doc as Record<string, unknown>;
  if (typeof d.issuer !== "string" || !sameIssuer(d.issuer, issuer))
    return {
      ok: false,
      detail: "discovery issuer does not match the configured issuer",
    };
  for (const key of ["authorization_endpoint", "token_endpoint", "jwks_uri"]) {
    const refused = ssoEndpointRefusal(d[key]);
    if (refused) return { ok: false, detail: `${key}: ${refused}` };
  }
  const methods = d.code_challenge_methods_supported;
  if (Array.isArray(methods) && !methods.includes("S256"))
    return { ok: false, detail: "the IdP does not support PKCE S256" };
  const types = d.response_types_supported;
  if (Array.isArray(types) && !types.includes("code"))
    return { ok: false, detail: "the IdP does not support the code flow" };
  return {
    ok: true,
    endpoints: {
      authorizationEndpoint: d.authorization_endpoint as string,
      tokenEndpoint: d.token_endpoint as string,
      jwksUri: d.jwks_uri as string,
    },
  };
}

export type SsoIdentityCheck =
  | { ok: true; email: string; subject: string }
  | { ok: false; failure: SsoSignInFailure; detail: string };

const fail = (failure: SsoSignInFailure, detail: string): SsoIdentityCheck => ({
  ok: false,
  failure,
  detail,
});

const EMAIL_FORBIDDEN = /[\s\u0000-\u001f\u007f]/;

function normalizedEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const email = raw.trim().toLowerCase();
  if (EMAIL_FORBIDDEN.test(email)) return null;
  const parts = email.split("@");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  return emailDomain(email) === parts[1] ? email : null;
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function ssoDomainAdmits(
  domains: readonly string[],
  email: string,
): boolean {
  const domain = emailDomain(email);
  return domain !== null && domains.includes(domain);
}

export function validateOidcClaims(
  claims: Record<string, unknown>,
  expected: {
    issuer: string;
    clientId: string;
    nonce: string;
    domains: readonly string[];
    now: number;
    skewMs?: number;
  },
): SsoIdentityCheck {
  const skew = expected.skewMs ?? SSO_CLOCK_SKEW_MS;
  const nowSec = expected.now / 1000;
  const skewSec = skew / 1000;
  if (
    typeof claims.iss !== "string" ||
    !sameIssuer(claims.iss, expected.issuer)
  )
    return fail(
      "issuer_mismatch",
      "the token issuer is not the configured IdP",
    );
  const aud = claims.aud;
  const audiences = Array.isArray(aud) ? aud : [aud];
  if (!audiences.includes(expected.clientId))
    return fail("audience_mismatch", "the token is not for this client");
  if (
    (audiences.length > 1 || claims.azp !== undefined) &&
    claims.azp !== expected.clientId
  )
    return fail("audience_mismatch", "the token's authorized party is wrong");
  if (!finite(claims.exp) || claims.exp + skewSec <= nowSec)
    return fail("token_expired", "the token has expired");
  if (!finite(claims.iat) || claims.iat - skewSec > nowSec)
    return fail("token_not_yet_valid", "the token was issued in the future");
  if (
    claims.nbf !== undefined &&
    (!finite(claims.nbf) || claims.nbf - skewSec > nowSec)
  )
    return fail("token_not_yet_valid", "the token is not valid yet");
  if (typeof claims.nonce !== "string" || claims.nonce !== expected.nonce)
    return fail("nonce_mismatch", "the token nonce does not match");
  if (typeof claims.sub !== "string" || !claims.sub)
    return fail("invalid_response", "the token has no subject");
  const email = normalizedEmail(claims.email);
  if (!email) return fail("email_missing", "the token has no email");
  if (claims.email_verified !== true)
    return fail("email_unverified", "the IdP did not verify the email");
  if (!ssoDomainAdmits(expected.domains, email))
    return fail("domain_mismatch", "the email domain is not the team's");
  return { ok: true, email, subject: claims.sub };
}

export type SamlAssertionFields = {
  statusSuccess: boolean;
  responseInResponseTo: string | null;
  responseDestination: string | null;
  issuer: string | null;
  assertionId: string | null;
  audiences: string[];
  recipient: string | null;
  confirmationInResponseTo: string | null;
  confirmationNotOnOrAfter: number | null;
  notBefore: number | null;
  notOnOrAfter: number | null;
  nameId: string | null;
  email: string | null;
};

export function validateSamlAssertion(
  fields: SamlAssertionFields,
  expected: {
    idpEntityId: string;
    spEntityId: string;
    acsUrl: string;
    requestId: string;
    domains: readonly string[];
    now: number;
    skewMs?: number;
  },
): SsoIdentityCheck {
  const skew = expected.skewMs ?? SSO_CLOCK_SKEW_MS;
  const now = expected.now;
  if (!fields.statusSuccess)
    return fail("idp_error", "the IdP did not report success");
  if (fields.issuer !== expected.idpEntityId)
    return fail("issuer_mismatch", "the assertion issuer is not the IdP");
  if (!fields.audiences.includes(expected.spEntityId))
    return fail("audience_mismatch", "the assertion is not for this service");
  if (fields.recipient !== expected.acsUrl)
    return fail("recipient_mismatch", "the assertion recipient is wrong");
  if (
    fields.responseDestination !== null &&
    fields.responseDestination !== expected.acsUrl
  )
    return fail("recipient_mismatch", "the response destination is wrong");
  if (
    fields.confirmationInResponseTo !== expected.requestId ||
    (fields.responseInResponseTo !== null &&
      fields.responseInResponseTo !== expected.requestId)
  )
    return fail(
      "in_response_to_mismatch",
      "the assertion answers another request",
    );
  if (!finite(fields.notBefore) || fields.notBefore - skew > now)
    return fail("token_not_yet_valid", "the assertion is not valid yet");
  if (!finite(fields.notOnOrAfter) || fields.notOnOrAfter + skew <= now)
    return fail("token_expired", "the assertion has expired");
  if (
    !finite(fields.confirmationNotOnOrAfter) ||
    fields.confirmationNotOnOrAfter + skew <= now
  )
    return fail("token_expired", "the subject confirmation has expired");
  if (!fields.assertionId)
    return fail("invalid_response", "the assertion has no ID");
  const email = normalizedEmail(fields.email ?? fields.nameId);
  if (!email) return fail("email_missing", "the assertion has no email");
  if (!ssoDomainAdmits(expected.domains, email))
    return fail("domain_mismatch", "the email domain is not the team's");
  return { ok: true, email, subject: fields.nameId ?? email };
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function randomSsoToken(bytes = 32): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function pkceS256Challenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return base64Url(new Uint8Array(digest));
}

export function wellFormedSsoToken(raw: unknown): raw is string {
  return (
    typeof raw === "string" &&
    raw.length >= SSO_TOKEN_MIN_LENGTH &&
    raw.length <= 256 &&
    /^[A-Za-z0-9_-]+$/.test(raw)
  );
}
