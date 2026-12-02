import { ssoEndpointRefusal } from "@codecast/policy/sso-sign-in";
import type { SsoProtocol } from "@codecast/policy/sso-state";
import {
  SsoIdpError,
  discoverOidc,
  fetchOidcKeySet,
} from "./oidc-client.effects";
import { SAML_SP_KEY_ENV, importSpSigningKey } from "./saml-request.rules";

export type SsoProbeTarget = {
  protocol: SsoProtocol;
  issuer_url: string;
  client_id: string | null;
  has_client_secret: boolean;
  saml_idp_entity_id: string | null;
  saml_sso_url: string | null;
  saml_signing_cert_count: number;
};

export type SsoProbeResult = { ok: true } | { ok: false; detail: string };

export async function probeSsoIdp(
  target: SsoProbeTarget,
): Promise<SsoProbeResult> {
  if (target.protocol === "oidc") {
    if (!target.client_id || !target.has_client_secret)
      return { ok: false, detail: "set the client ID and client secret" };
    try {
      const endpoints = await discoverOidc(target.issuer_url);
      await fetchOidcKeySet(endpoints.jwksUri);
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        detail:
          err instanceof SsoIdpError ? err.message : "the IdP did not answer",
      };
    }
  }
  if (!target.saml_idp_entity_id || target.saml_signing_cert_count === 0)
    return { ok: false, detail: "upload the IdP metadata XML" };
  const refused = ssoEndpointRefusal(target.saml_sso_url);
  if (refused) return { ok: false, detail: `sign-in URL: ${refused}` };
  const key = process.env[SAML_SP_KEY_ENV];
  if (!key)
    return { ok: false, detail: "this deployment has no SAML signing key" };
  try {
    await importSpSigningKey(key);
  } catch {
    return {
      ok: false,
      detail: "this deployment's SAML signing key is invalid",
    };
  }
  return { ok: true };
}
