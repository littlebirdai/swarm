import {
  afterAll,
  afterEach,
  beforeAll,
  expect,
  setDefaultTimeout,
} from "bun:test";
import { inflateSync, strFromU8 } from "fflate";
import { api } from "../convex/_generated/api";
import { pkceS256Challenge } from "@codecast/policy/sso-sign-in";
import { randomSsoToken } from "@codecast/policy/sso-sign-in";
import {
  CLIENT_SECRET,
  ISSUER,
  setupTeamSso,
  withSsoSecretKey,
} from "./team-sso.testkit";
import {
  CONVEX_SITE_URL,
  PUBLIC_IP,
  SAML_IDP_ENTITY,
  SAML_IDP_SSO_URL,
  SITE_URL,
  fakeNetwork,
  oidcSigner,
  patchEnv,
  rsaKeyPair,
  type FakeRoute,
} from "./sso-idp.testkit";

export const sp = rsaKeyPair();
export const samlIdp = rsaKeyPair();
export function withSsoSignInEnv() {
  setDefaultTimeout(120_000);
  withSsoSecretKey();
  let restoreEnv: () => void;
  beforeAll(() => {
    restoreEnv = patchEnv({
      SITE_URL,
      CONVEX_SITE_URL,
      SSO_SAML_SP_PRIVATE_KEY: sp.privatePem,
    });
  });
  afterAll(() => restoreEnv());
  afterEach(() => {
    net.current?.restore();
    net.current = null;
  });
}

export const net: { current: { calls: string[]; restore: () => void } | null } =
  {
    current: null,
  };

export const REBOUND_ISSUER = "https://rebound.acme.dev/oauth2";
export const rebound = (host: string) =>
  host.startsWith("rebound.") ? ["10.0.0.7"] : [PUBLIC_IP];
export const DISCOVERY = `${ISSUER}/.well-known/openid-configuration`;
export const discoveryDoc = (patch: Record<string, unknown> = {}) => ({
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/authorize`,
  token_endpoint: `${ISSUER}/token`,
  jwks_uri: `${ISSUER}/keys`,
  code_challenge_methods_supported: ["S256"],
  response_types_supported: ["code"],
  ...patch,
});

export type OidcIdp = {
  claims: (nonce: string) => Record<string, unknown>;
  discovery?: Record<string, unknown>;
  discoveryResponse?: () => Response;
  signWith?: "other";
  tokenRequests: URLSearchParams[];
};

export async function oidcIdp(
  idp: OidcIdp,
  resolve?: (host: string) => string[],
) {
  const signer = await oidcSigner();
  const rogue = await oidcSigner();
  let challenge = "";
  let nonce = "";
  const routes: FakeRoute = async (url, init) => {
    const href = url.toString();
    if (href === DISCOVERY)
      return (
        idp.discoveryResponse?.() ?? Response.json(discoveryDoc(idp.discovery))
      );
    if (href === `${ISSUER}/keys`) return Response.json(signer.jwks);
    if (href === `${ISSUER}/token`) {
      const form = new URLSearchParams(String(init?.body));
      idp.tokenRequests.push(form);
      if (
        (await pkceS256Challenge(form.get("code_verifier") ?? "")) !== challenge
      )
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      const sign = idp.signWith === "other" ? rogue.sign : signer.sign;
      return Response.json({ id_token: await sign(idp.claims(nonce)) });
    }
    return null;
  };
  net.current = fakeNetwork(routes, resolve);
  return {
    remember(location: URL) {
      challenge = location.searchParams.get("code_challenge") ?? "";
      nonce = location.searchParams.get("nonce") ?? "";
    },
  };
}

export const goodClaims = (
  nonce: string,
  patch: Record<string, unknown> = {},
) => ({
  iss: ISSUER,
  aud: "codecast",
  sub: "idp-ada",
  exp: Math.floor(Date.now() / 1000) + 300,
  iat: Math.floor(Date.now() / 1000) - 5,
  nonce,
  email: "ada@acme.dev",
  email_verified: true,
  ...patch,
});

export async function enforcedOidcTeam() {
  const s = await setupTeamSso();
  await s.draft(s.ada, { client_secret: CLIENT_SECRET });
  await s.verify(s.ada);
  await s.as(s.ada).mutation(api.teamSso.setEnforcementMode, {
    team_id: s.team,
    mode: "enforced",
  });
  return s;
}

export function loginParams(res: Response): URLSearchParams {
  const location = res.headers.get("location") ?? "";
  expect(location.startsWith(`${SITE_URL}/login?`)).toBe(true);
  return new URL(location).searchParams;
}

export async function startSignIn(
  t: any,
  email: string,
  binding: string,
): Promise<Response> {
  return t.fetch(
    `/auth/sso/start?email=${encodeURIComponent(email)}&binding=${binding}`,
    { method: "GET" },
  );
}

export async function runOidc(
  claims: (nonce: string) => Record<string, unknown>,
  options: Partial<OidcIdp> = {},
) {
  const s = await enforcedOidcTeam();
  const idp: OidcIdp = { claims, tokenRequests: [], ...options };
  const fake = await oidcIdp(idp);
  const binding = randomSsoToken();
  const started = await startSignIn(s.t, "ada@acme.dev", binding);
  expect(started.status).toBe(302);
  const authorize = new URL(started.headers.get("location")!);
  fake.remember(authorize);
  const callback = (state = authorize.searchParams.get("state")!) =>
    s.t.fetch(
      `/auth/sso/callback/oidc?state=${encodeURIComponent(state)}&code=code-1`,
      { method: "GET" },
    );
  return { s, idp, binding, authorize, callback };
}

export async function enforcedSamlTeam() {
  const s = await setupTeamSso();
  await s.draft(s.ada, { protocol: "saml", client_id: "" });
  await s.t.run(async (ctx) => {
    const row = await ctx.db
      .query("team_sso_configs")
      .withIndex("by_team_id", (q) => q.eq("team_id", s.team))
      .first();
    await ctx.db.patch(row!._id, {
      saml_idp_entity_id: SAML_IDP_ENTITY,
      saml_sso_url: SAML_IDP_SSO_URL,
      saml_signing_certs: [samlIdp.publicPem],
    });
  });
  await s.verify(s.ada);
  await s.as(s.ada).mutation(api.teamSso.setEnforcementMode, {
    team_id: s.team,
    mode: "enforced",
  });
  net.current = fakeNetwork(() => null);
  return s;
}

export async function samlStart(s: { t: any }) {
  const started = await startSignIn(s.t, "ada@acme.dev", randomSsoToken());
  expect(started.status).toBe(302);
  const location = new URL(started.headers.get("location")!);
  const q = location.searchParams;
  const xml = strFromU8(
    inflateSync(Buffer.from(q.get("SAMLRequest")!, "base64")),
  );
  const requestId = xml.match(/ ID="([^"]+)"/)![1]!;
  return { location, xml, requestId, relayState: q.get("RelayState")! };
}

export const postSaml = (t: any, response: string, relayState: string) =>
  t.fetch("/auth/sso/callback/saml", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      SAMLResponse: response,
      RelayState: relayState,
    }).toString(),
  });
