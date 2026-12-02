import type { HttpRouter } from "convex/server";
import { httpAction } from "../../_generated/server";
import { internal } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import {
  pkceS256Challenge,
  randomSsoToken,
  ssoEndpointRefusal,
  validateOidcClaims,
  validateSamlAssertion,
  wellFormedSsoToken,
  type SsoSignInFailure,
} from "@codecast/policy/sso-sign-in";
import { emailDomain } from "@codecast/policy/sso-state";
import { sha256Hex } from "../hash";
import { ipRateLimited } from "../httpRateLimit";
import {
  SsoIdpError,
  discoverOidc,
  exchangeOidcCode,
  oidcAuthorizeUrl,
  verifiedIdTokenClaims,
} from "./oidc-client.effects";
import {
  SAML_SP_CERT_ENV,
  SAML_SP_KEY_ENV,
  authnRequestXml,
  importSpSigningKey,
  samlRequestId,
  signedRedirectUrl,
  spMetadataXml,
} from "./saml-request.rules";
import { MAX_SAML_XML } from "./saml-metadata.rules";
import {
  decryptSsoClientSecret,
  decryptSsoRequestSecrets,
  encryptSsoRequestSecrets,
} from "./sso-secrets.effects";

export const SSO_START_PATH = "/auth/sso/start";
export const SSO_OIDC_CALLBACK_PATH = "/auth/sso/callback/oidc";
export const SSO_SAML_CALLBACK_PATH = "/auth/sso/callback/saml";
export const SSO_SAML_METADATA_PATH = "/auth/sso/saml/metadata";

const START_LIMIT = 30;
const CALLBACK_LIMIT = 60;
const LIMIT_WINDOW_MS = 10 * 60 * 1000;

function convexSite(): string {
  return (process.env.CONVEX_SITE_URL ?? "").replace(/\/+$/, "");
}

export function ssoServiceUrls() {
  const site = convexSite();
  return {
    oidcRedirectUri: `${site}${SSO_OIDC_CALLBACK_PATH}`,
    samlAcsUrl: `${site}${SSO_SAML_CALLBACK_PATH}`,
    samlSpEntityId: `${site}${SSO_SAML_METADATA_PATH}`,
  };
}

function toLogin(params: Record<string, string>, status = 302): Response {
  const site = (process.env.SITE_URL ?? "").replace(/\/+$/, "");
  const query = new URLSearchParams(params).toString();
  return new Response(null, {
    status,
    headers: {
      Location: `${site}/login?${query}`,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

const loginError = (code: string, status = 302) =>
  toLogin({ sso_error: code }, status);

function redirectTo(url: string): Response {
  return new Response(null, {
    status: 302,
    headers: {
      Location: url,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

export const ssoStart = httpAction(async (ctx, request) => {
  const limited = await ipRateLimited(
    ctx,
    request,
    "sso_start",
    START_LIMIT,
    LIMIT_WINDOW_MS,
  );
  if (limited) return limited;
  const url = new URL(request.url);
  const email = (url.searchParams.get("email") ?? "").trim().toLowerCase();
  const binding = url.searchParams.get("binding");
  if (!emailDomain(email) || email.length > 320)
    return loginError("invalid_email");
  if (!wellFormedSsoToken(binding)) return loginError("invalid_request");
  const target = await ctx.runQuery(internal.ssoSignIn.signInTargetForEmail, {
    email,
  });
  if (!target) return loginError("sso_not_configured");
  const state = randomSsoToken();
  const stateHash = await sha256Hex(state);
  const bindingHash = await sha256Hex(binding);
  try {
    if (target.protocol === "oidc") {
      if (!target.client_id || !target.has_client_secret)
        return loginError("sso_not_configured");
      const endpoints = await discoverOidc(target.issuer_url);
      const codeVerifier = randomSsoToken();
      const nonce = randomSsoToken();
      await ctx.runMutation(internal.ssoSignIn.openRequest, {
        team_id: target.team_id,
        protocol: "oidc",
        state_hash: stateHash,
        binding_hash: bindingHash,
        secrets_enc: await encryptSsoRequestSecrets({
          code_verifier: codeVerifier,
          nonce,
        }),
      });
      return redirectTo(
        oidcAuthorizeUrl(endpoints, {
          clientId: target.client_id,
          redirectUri: ssoServiceUrls().oidcRedirectUri,
          state,
          nonce,
          codeChallenge: await pkceS256Challenge(codeVerifier),
          loginHint: email,
        }),
      );
    }
    const keyPem = process.env[SAML_SP_KEY_ENV];
    if (!keyPem || !target.saml_sso_url)
      return loginError("sso_not_configured");
    if (ssoEndpointRefusal(target.saml_sso_url))
      return loginError("idp_unreachable");
    const key = await importSpSigningKey(keyPem);
    const requestId = samlRequestId(randomSsoToken());
    await ctx.runMutation(internal.ssoSignIn.openRequest, {
      team_id: target.team_id,
      protocol: "saml",
      state_hash: stateHash,
      binding_hash: bindingHash,
      saml_request_id: requestId,
    });
    const urls = ssoServiceUrls();
    return redirectTo(
      await signedRedirectUrl(
        target.saml_sso_url,
        authnRequestXml({
          requestId,
          issueInstant: Date.now(),
          destination: target.saml_sso_url,
          acsUrl: urls.samlAcsUrl,
          spEntityId: urls.samlSpEntityId,
        }),
        state,
        key,
      ),
    );
  } catch (err) {
    return loginError(
      err instanceof SsoIdpError ? err.failure : "sso_not_configured",
    );
  }
});

async function finish(
  ctx: any,
  requestId: Id<"sso_auth_requests">,
  identity: { email: string; subject: string },
  assertion: { id: string; expiresAt: number } | null,
  status: number,
): Promise<Response> {
  const grant = randomSsoToken();
  const done = await ctx.runMutation(internal.ssoSignIn.completeRequest, {
    request_id: requestId,
    email: identity.email,
    subject: identity.subject,
    grant_hash: await sha256Hex(grant),
    ...(assertion
      ? {
          assertion_id: assertion.id,
          assertion_expires_at: assertion.expiresAt,
        }
      : {}),
  });
  return done.ok
    ? toLogin({ sso_grant: grant }, status)
    : loginError(done.failure, status);
}

async function reject(
  ctx: any,
  requestId: Id<"sso_auth_requests">,
  failure: SsoSignInFailure,
  status: number,
): Promise<Response> {
  await ctx.runMutation(internal.ssoSignIn.rejectRequest, {
    request_id: requestId,
    failure,
  });
  return loginError(failure, status);
}

export const ssoOidcCallback = httpAction(async (ctx, request) => {
  const limited = await ipRateLimited(
    ctx,
    request,
    "sso_callback",
    CALLBACK_LIMIT,
    LIMIT_WINDOW_MS,
  );
  if (limited) return limited;
  const url = new URL(request.url);
  const state = url.searchParams.get("state") ?? "";
  const consumed = await ctx.runMutation(internal.ssoSignIn.consumeRequest, {
    state,
    protocol: "oidc",
  });
  if (!consumed.ok) return loginError(consumed.failure);
  const requestId = consumed.request_id;
  const code = url.searchParams.get("code");
  if (url.searchParams.get("error") || !code)
    return reject(ctx, requestId, "idp_error", 302);
  try {
    const secrets = consumed.secrets_enc
      ? await decryptSsoRequestSecrets(consumed.secrets_enc)
      : null;
    const clientSecret = consumed.client_secret_enc
      ? await decryptSsoClientSecret(consumed.client_secret_enc)
      : null;
    if (!secrets || !clientSecret || !consumed.client_id)
      return reject(ctx, requestId, "sso_not_active", 302);
    const endpoints = await discoverOidc(consumed.issuer_url);
    const idToken = await exchangeOidcCode(endpoints, {
      code,
      codeVerifier: secrets.code_verifier,
      clientId: consumed.client_id,
      clientSecret,
      redirectUri: ssoServiceUrls().oidcRedirectUri,
    });
    const claims = await verifiedIdTokenClaims(idToken, endpoints.jwksUri);
    const checked = validateOidcClaims(claims, {
      issuer: consumed.issuer_url,
      clientId: consumed.client_id,
      nonce: secrets.nonce,
      domains: consumed.domains,
      now: Date.now(),
    });
    if (!checked.ok) return reject(ctx, requestId, checked.failure, 302);
    return finish(ctx, requestId, checked, null, 302);
  } catch (err) {
    return reject(
      ctx,
      requestId,
      err instanceof SsoIdpError ? err.failure : "invalid_response",
      302,
    );
  }
});

export const ssoSamlCallback = httpAction(async (ctx, request) => {
  const limited = await ipRateLimited(
    ctx,
    request,
    "sso_callback",
    CALLBACK_LIMIT,
    LIMIT_WINDOW_MS,
  );
  if (limited) return limited;
  const body = await request.text();
  if (body.length > MAX_SAML_XML * 2)
    return loginError("invalid_response", 303);
  const form = new URLSearchParams(body);
  const consumed = await ctx.runMutation(internal.ssoSignIn.consumeRequest, {
    state: form.get("RelayState") ?? "",
    protocol: "saml",
  });
  if (!consumed.ok) return loginError(consumed.failure, 303);
  const requestId = consumed.request_id;
  const samlResponse = form.get("SAMLResponse");
  if (
    !samlResponse ||
    !consumed.saml_request_id ||
    !consumed.saml_idp_entity_id
  )
    return reject(ctx, requestId, "invalid_response", 303);
  const verified = await ctx.runAction(internal.ssoSaml.verifyResponse, {
    saml_response: samlResponse,
    certs: consumed.saml_signing_certs,
  });
  if (!verified.ok) return reject(ctx, requestId, verified.failure, 303);
  const urls = ssoServiceUrls();
  const checked = validateSamlAssertion(verified.fields, {
    idpEntityId: consumed.saml_idp_entity_id,
    spEntityId: urls.samlSpEntityId,
    acsUrl: urls.samlAcsUrl,
    requestId: consumed.saml_request_id,
    domains: consumed.domains,
    now: Date.now(),
  });
  if (!checked.ok) return reject(ctx, requestId, checked.failure, 303);
  return finish(
    ctx,
    requestId,
    checked,
    {
      id: verified.fields.assertionId!,
      expiresAt: verified.fields.notOnOrAfter!,
    },
    303,
  );
});

export const ssoSamlMetadata = httpAction(async () => {
  const urls = ssoServiceUrls();
  return new Response(
    spMetadataXml({
      spEntityId: urls.samlSpEntityId,
      acsUrl: urls.samlAcsUrl,
      certificatePem: process.env[SAML_SP_CERT_ENV] ?? null,
    }),
    {
      status: 200,
      headers: { "Content-Type": "application/samlmetadata+xml" },
    },
  );
});

export function registerSsoRoutes(http: HttpRouter): void {
  http.route({ path: SSO_START_PATH, method: "GET", handler: ssoStart });
  http.route({
    path: SSO_OIDC_CALLBACK_PATH,
    method: "GET",
    handler: ssoOidcCallback,
  });
  http.route({
    path: SSO_SAML_CALLBACK_PATH,
    method: "POST",
    handler: ssoSamlCallback,
  });
  http.route({
    path: SSO_SAML_METADATA_PATH,
    method: "GET",
    handler: ssoSamlMetadata,
  });
}
