import { generateKeyPairSync } from "node:crypto";
import { spyOn } from "bun:test";
import { SignedXml } from "xml-crypto";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

export const SAML_IDP_ENTITY = "https://idp.acme.dev/saml";
export const SAML_IDP_SSO_URL = "https://idp.acme.dev/saml/sso";
export const SITE_URL = "https://app.codecast.test";
export const CONVEX_SITE_URL = "https://convex.codecast.test";
export const ACS_URL = `${CONVEX_SITE_URL}/auth/sso/callback/saml`;
export const SP_ENTITY = `${CONVEX_SITE_URL}/auth/sso/saml/metadata`;
export const OIDC_REDIRECT_URI = `${CONVEX_SITE_URL}/auth/sso/callback/oidc`;
export const PUBLIC_IP = "93.184.216.34";

const EXC_C14N = "http://www.w3.org/2001/10/xml-exc-c14n#";
const ENVELOPED = "http://www.w3.org/2000/09/xmldsig#enveloped-signature";

export function rsaKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  return {
    privatePem: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
    publicPem: publicKey.export({ type: "spki", format: "pem" }) as string,
  };
}

export type SamlAssertionInput = {
  assertionId?: string;
  responseId?: string;
  inResponseTo: string;
  email?: string;
  issuer?: string;
  audience?: string;
  recipient?: string;
  notBefore?: number;
  notOnOrAfter?: number;
  status?: string;
};

const iso = (ms: number) => new Date(ms).toISOString();

export function samlAssertionXml(input: SamlAssertionInput): string {
  const now = Date.now();
  const notOnOrAfter = input.notOnOrAfter ?? now + 5 * 60_000;
  return (
    `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${input.assertionId ?? "_assert1"}" Version="2.0" IssueInstant="${iso(now)}">` +
    `<saml:Issuer>${input.issuer ?? SAML_IDP_ENTITY}</saml:Issuer>` +
    `<saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${input.email ?? "ada@acme.dev"}</saml:NameID>` +
    `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">` +
    `<saml:SubjectConfirmationData InResponseTo="${input.inResponseTo}" Recipient="${input.recipient ?? ACS_URL}" NotOnOrAfter="${iso(notOnOrAfter)}"/>` +
    `</saml:SubjectConfirmation></saml:Subject>` +
    `<saml:Conditions NotBefore="${iso(input.notBefore ?? now - 60_000)}" NotOnOrAfter="${iso(notOnOrAfter)}">` +
    `<saml:AudienceRestriction><saml:Audience>${input.audience ?? SP_ENTITY}</saml:Audience></saml:AudienceRestriction></saml:Conditions>` +
    `<saml:AttributeStatement><saml:Attribute Name="email"><saml:AttributeValue>${input.email ?? "ada@acme.dev"}</saml:AttributeValue></saml:Attribute></saml:AttributeStatement>` +
    `</saml:Assertion>`
  );
}

export function samlResponseXml(
  input: SamlAssertionInput,
  assertion = samlAssertionXml(input),
): string {
  return (
    `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${input.responseId ?? "_resp1"}" Version="2.0" IssueInstant="${iso(Date.now())}" Destination="${ACS_URL}" InResponseTo="${input.inResponseTo}">` +
    `<saml:Issuer>${input.issuer ?? SAML_IDP_ENTITY}</saml:Issuer>` +
    `<samlp:Status><samlp:StatusCode Value="${input.status ?? "urn:oasis:names:tc:SAML:2.0:status:Success"}"/></samlp:Status>` +
    assertion +
    `</samlp:Response>`
  );
}

export function signXml(
  xml: string,
  privatePem: string,
  target: "Assertion" | "Response",
  algorithms: { signature?: string; digest?: string } = {},
): string {
  const sig = new SignedXml({
    privateKey: privatePem,
    canonicalizationAlgorithm: EXC_C14N,
    signatureAlgorithm:
      algorithms.signature ??
      "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256",
  });
  sig.addReference({
    xpath: `/*[local-name(.)='Response']${target === "Assertion" ? "/*[local-name(.)='Assertion']" : ""}`,
    transforms: [ENVELOPED, EXC_C14N],
    digestAlgorithm:
      algorithms.digest ?? "http://www.w3.org/2001/04/xmlenc#sha256",
  });
  sig.computeSignature(xml, {
    location: {
      reference: `/*[local-name(.)='Response']${target === "Assertion" ? "/*[local-name(.)='Assertion']" : ""}/*[local-name(.)='Issuer']`,
      action: "after",
    },
  });
  return sig.getSignedXml();
}

export const b64 = (xml: string) => Buffer.from(xml, "utf8").toString("base64");

export async function oidcSigner() {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
  return {
    jwks: { keys: [jwk] },
    sign: (claims: Record<string, unknown>, key = privateKey) =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: "RS256", kid: "k1" })
        .sign(key),
  };
}

export type FakeRoute = (
  url: URL,
  init: RequestInit | undefined,
) => Response | null | Promise<Response | null>;

export function fakeNetwork(
  routes: FakeRoute,
  resolve: (host: string) => string[] = () => [PUBLIC_IP],
) {
  const calls: string[] = [];
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (
    input: any,
    init?: RequestInit,
  ) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    calls.push(url.toString());
    if (
      url.hostname === "cloudflare-dns.com" ||
      url.hostname === "dns.google"
    ) {
      const type = url.searchParams.get("type");
      const addrs = resolve(url.searchParams.get("name") ?? "").filter(
        (a) => a.includes(":") === (type === "AAAA"),
      );
      return Response.json({
        Status: 0,
        Answer: addrs.map((data) => ({
          type: type === "AAAA" ? 28 : 1,
          data,
          TTL: 60,
        })),
      });
    }
    const answer = await routes(url, init);
    if (!answer) return new Response("not found", { status: 404 });
    return answer;
  }) as any);
  return { calls, restore: () => spy.mockRestore() };
}

export function patchEnv(values: Record<string, string | undefined>) {
  const saved = Object.fromEntries(
    Object.keys(values).map((k) => [k, process.env[k]]),
  );
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}
