import { deflateSync, strToU8 } from "fflate";

export const SAML_SP_KEY_ENV = "SSO_SAML_SP_PRIVATE_KEY";
export const SAML_SP_CERT_ENV = "SSO_SAML_SP_CERTIFICATE";
export const RSA_SHA256 = "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256";
const POST_BINDING = "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST";

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

export function samlRequestId(token: string): string {
  return `_${token}`;
}

export function authnRequestXml(input: {
  requestId: string;
  issueInstant: number;
  destination: string;
  acsUrl: string;
  spEntityId: string;
}): string {
  return (
    `<samlp:AuthnRequest xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol"` +
    ` xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"` +
    ` ID="${escapeXml(input.requestId)}" Version="2.0"` +
    ` IssueInstant="${new Date(input.issueInstant).toISOString()}"` +
    ` Destination="${escapeXml(input.destination)}"` +
    ` AssertionConsumerServiceURL="${escapeXml(input.acsUrl)}"` +
    ` ProtocolBinding="${POST_BINDING}">` +
    `<saml:Issuer>${escapeXml(input.spEntityId)}</saml:Issuer>` +
    `<samlp:NameIDPolicy Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress" AllowCreate="true"/>` +
    `</samlp:AuthnRequest>`
  );
}

function pemBody(pem: string, label: string): Uint8Array<ArrayBuffer> | null {
  const match = pem.match(
    new RegExp(
      `-----BEGIN ${label}-----([A-Za-z0-9+/=\\s]+)-----END ${label}-----`,
    ),
  );
  if (!match) return null;
  const binary = atob(match[1]!.replace(/\s+/g, ""));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export async function importSpSigningKey(pem: string): Promise<CryptoKey> {
  const der = pemBody(pem, "PRIVATE KEY");
  if (!der) throw new Error(`${SAML_SP_KEY_ENV} must be a PKCS#8 PEM key`);
  return crypto.subtle.importKey(
    "pkcs8",
    der,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

export async function signedRedirectUrl(
  ssoUrl: string,
  xml: string,
  relayState: string,
  key: CryptoKey,
): Promise<string> {
  const query =
    `SAMLRequest=${encodeURIComponent(base64(deflateSync(strToU8(xml))))}` +
    `&RelayState=${encodeURIComponent(relayState)}` +
    `&SigAlg=${encodeURIComponent(RSA_SHA256)}`;
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      key,
      new TextEncoder().encode(query),
    ),
  );
  const url = new URL(ssoUrl);
  const joiner = url.search ? "&" : "?";
  return `${url.toString()}${joiner}${query}&Signature=${encodeURIComponent(base64(signature))}`;
}

export function spMetadataXml(input: {
  spEntityId: string;
  acsUrl: string;
  certificatePem: string | null;
}): string {
  const cert = input.certificatePem
    ?.replace(/-----(BEGIN|END) CERTIFICATE-----/g, "")
    .replace(/\s+/g, "");
  const keyDescriptor = cert
    ? `<md:KeyDescriptor use="signing"><ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#"><ds:X509Data><ds:X509Certificate>${cert}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor>`
    : "";
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${escapeXml(input.spEntityId)}">` +
    `<md:SPSSODescriptor AuthnRequestsSigned="true" WantAssertionsSigned="true" protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">` +
    keyDescriptor +
    `<md:NameIDFormat>urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress</md:NameIDFormat>` +
    `<md:AssertionConsumerService Binding="${POST_BINDING}" Location="${escapeXml(input.acsUrl)}" index="0" isDefault="true"/>` +
    `</md:SPSSODescriptor></md:EntityDescriptor>`
  );
}
