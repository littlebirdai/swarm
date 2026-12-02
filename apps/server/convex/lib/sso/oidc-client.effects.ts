import { compactVerify, createLocalJWKSet, errors as joseErrors } from "jose";
import {
  oidcDiscoveryRefusal,
  ssoEndpointRefusal,
  type OidcEndpoints,
  type SsoSignInFailure,
} from "@codecast/policy/sso-sign-in";
import { guardedFetch, type GuardedFetchOptions } from "../guardedFetch";

const MAX_IDP_BODY = 256_000;
const IDP_TIMEOUT_MS = 10_000;
export const ID_TOKEN_ALGORITHMS = [
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "EdDSA",
];

export class SsoIdpError extends Error {
  constructor(
    readonly failure: SsoSignInFailure,
    detail: string,
  ) {
    super(detail);
    this.name = "SsoIdpError";
  }
}

async function idpJson(
  url: string,
  init: RequestInit,
  opts: GuardedFetchOptions,
): Promise<unknown> {
  const refused = ssoEndpointRefusal(url);
  if (refused) throw new SsoIdpError("idp_unreachable", refused);
  let res: Response;
  try {
    res = await guardedFetch(
      url,
      { ...init, signal: AbortSignal.timeout(IDP_TIMEOUT_MS) },
      { ...opts, maxRedirects: 0 },
    );
  } catch (err) {
    throw new SsoIdpError(
      "idp_unreachable",
      err instanceof Error ? err.message : "the IdP did not answer",
    );
  }
  if (res.status >= 300 && res.status < 400)
    throw new SsoIdpError(
      "idp_unreachable",
      "the IdP answered with a redirect",
    );
  const text = await res.text();
  if (text.length > MAX_IDP_BODY)
    throw new SsoIdpError("invalid_response", "the IdP answer is too large");
  if (!res.ok)
    throw new SsoIdpError("idp_error", `the IdP answered ${res.status}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new SsoIdpError("invalid_response", "the IdP answer is not JSON");
  }
}

export async function discoverOidc(
  issuer: string,
  opts: GuardedFetchOptions = {},
): Promise<OidcEndpoints> {
  const doc = await idpJson(
    `${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`,
    { headers: { Accept: "application/json" } },
    opts,
  );
  const checked = oidcDiscoveryRefusal(doc, issuer);
  if (!checked.ok) throw new SsoIdpError("invalid_response", checked.detail);
  return checked.endpoints;
}

export function oidcAuthorizeUrl(
  endpoints: OidcEndpoints,
  input: {
    clientId: string;
    redirectUri: string;
    state: string;
    nonce: string;
    codeChallenge: string;
    loginHint: string;
  },
): string {
  const url = new URL(endpoints.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("scope", "openid email profile");
  url.searchParams.set("state", input.state);
  url.searchParams.set("nonce", input.nonce);
  url.searchParams.set("code_challenge", input.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("login_hint", input.loginHint);
  return url.toString();
}

export async function exchangeOidcCode(
  endpoints: OidcEndpoints,
  input: {
    code: string;
    codeVerifier: string;
    clientId: string;
    clientSecret: string;
    redirectUri: string;
  },
  opts: GuardedFetchOptions = {},
): Promise<string> {
  const basic = btoa(
    `${encodeURIComponent(input.clientId)}:${encodeURIComponent(input.clientSecret)}`,
  );
  const body = await idpJson(
    endpoints.tokenEndpoint,
    {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${basic}`,
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: input.code,
        redirect_uri: input.redirectUri,
        code_verifier: input.codeVerifier,
      }).toString(),
    },
    opts,
  );
  const idToken = (body as { id_token?: unknown } | null)?.id_token;
  if (typeof idToken !== "string" || !idToken)
    throw new SsoIdpError("invalid_response", "the IdP sent no ID token");
  return idToken;
}

export async function fetchOidcKeySet(
  jwksUri: string,
  opts: GuardedFetchOptions = {},
): Promise<{ keys: any[] }> {
  const jwks = await idpJson(
    jwksUri,
    { headers: { Accept: "application/json" } },
    opts,
  );
  const keys = (jwks as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(keys) || keys.length === 0)
    throw new SsoIdpError("invalid_response", "the IdP key set has no keys");
  return { keys };
}

export async function verifiedIdTokenClaims(
  idToken: string,
  jwksUri: string,
  opts: GuardedFetchOptions = {},
): Promise<Record<string, unknown>> {
  const jwks = await fetchOidcKeySet(jwksUri, opts);
  let payload: Uint8Array;
  try {
    ({ payload } = await compactVerify(idToken, createLocalJWKSet(jwks), {
      algorithms: ID_TOKEN_ALGORITHMS,
    }));
  } catch (err) {
    if (
      err instanceof joseErrors.JWSInvalid ||
      err instanceof joseErrors.JOSEAlgNotAllowed
    )
      throw new SsoIdpError("invalid_response", "the ID token is malformed");
    throw new SsoIdpError("signature_invalid", "the ID token signature fails");
  }
  try {
    const claims = JSON.parse(new TextDecoder().decode(payload));
    if (claims && typeof claims === "object" && !Array.isArray(claims))
      return claims;
  } catch {}
  throw new SsoIdpError("invalid_response", "the ID token payload is not JSON");
}
