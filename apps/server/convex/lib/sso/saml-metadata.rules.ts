import { DOMParser } from "@xmldom/xmldom";
import { ssoEndpointRefusal } from "@codecast/policy/sso-sign-in";

export const SAML_METADATA_NS = "urn:oasis:names:tc:SAML:2.0:metadata";
export const XMLDSIG_NS = "http://www.w3.org/2000/09/xmldsig#";
export const SAML_REDIRECT_BINDING =
  "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect";
export const MAX_SAML_XML = 512_000;
const MAX_SIGNING_CERTS = 5;

export type SamlIdpMetadata = {
  entityId: string;
  ssoUrl: string;
  signingCerts: string[];
};

export function samlXmlRefusal(xml: string): string | null {
  if (xml.length > MAX_SAML_XML) return "XML is too large";
  if (/<!DOCTYPE|<!ENTITY/i.test(xml))
    return "XML must not carry a DOCTYPE or entity declarations";
  return null;
}

export function parseSamlXml(xml: string): Document | null {
  let failed = false;
  const onError = () => {
    failed = true;
  };
  const doc = new DOMParser({
    errorHandler: { error: onError, fatalError: onError },
  }).parseFromString(xml, "text/xml");
  return failed || !doc?.documentElement ? null : (doc as unknown as Document);
}

export function childElements(
  parent: Element,
  ns: string,
  localName: string,
): Element[] {
  const out: Element[] = [];
  for (let node = parent.firstChild; node; node = node.nextSibling)
    if (
      node.nodeType === 1 &&
      (node as Element).namespaceURI === ns &&
      (node as Element).localName === localName
    )
      out.push(node as Element);
  return out;
}

export function textOf(el: Element | undefined): string | null {
  const text = el?.textContent?.trim();
  return text ? text : null;
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

export function certificatePem(base64Der: string): string | null {
  const body = base64Der.replace(/\s+/g, "");
  if (!body || body.length % 4 !== 0 || !BASE64.test(body)) return null;
  const lines = body.match(/.{1,64}/g)!.join("\n");
  return `-----BEGIN CERTIFICATE-----\n${lines}\n-----END CERTIFICATE-----\n`;
}

export function parseSamlIdpMetadata(
  xml: string,
): { ok: true; metadata: SamlIdpMetadata } | { ok: false; detail: string } {
  const refused = samlXmlRefusal(xml);
  if (refused) return { ok: false, detail: refused };
  const doc = parseSamlXml(xml);
  const root = doc?.documentElement;
  if (
    !root ||
    root.namespaceURI !== SAML_METADATA_NS ||
    root.localName !== "EntityDescriptor"
  )
    return { ok: false, detail: "metadata must be one EntityDescriptor" };
  const entityId = root.getAttribute("entityID")?.trim();
  if (!entityId) return { ok: false, detail: "metadata has no entityID" };
  const idps = childElements(root, SAML_METADATA_NS, "IDPSSODescriptor");
  if (idps.length !== 1)
    return { ok: false, detail: "metadata must have one IDPSSODescriptor" };
  const idp = idps[0]!;
  const service = childElements(
    idp,
    SAML_METADATA_NS,
    "SingleSignOnService",
  ).find((el) => el.getAttribute("Binding") === SAML_REDIRECT_BINDING);
  const ssoUrl = service?.getAttribute("Location")?.trim() ?? "";
  if (!service)
    return { ok: false, detail: "metadata has no HTTP-Redirect sign-in URL" };
  const urlRefusal = ssoEndpointRefusal(ssoUrl);
  if (urlRefusal) return { ok: false, detail: `sign-in URL: ${urlRefusal}` };
  const signingCerts: string[] = [];
  for (const key of childElements(idp, SAML_METADATA_NS, "KeyDescriptor")) {
    const use = key.getAttribute("use");
    if (use && use !== "signing") continue;
    for (const info of childElements(key, XMLDSIG_NS, "KeyInfo"))
      for (const data of childElements(info, XMLDSIG_NS, "X509Data"))
        for (const cert of childElements(data, XMLDSIG_NS, "X509Certificate")) {
          const pem = certificatePem(cert.textContent ?? "");
          if (!pem) return { ok: false, detail: "a certificate is not base64" };
          if (!signingCerts.includes(pem)) signingCerts.push(pem);
        }
  }
  if (signingCerts.length === 0)
    return { ok: false, detail: "metadata has no signing certificate" };
  if (signingCerts.length > MAX_SIGNING_CERTS)
    return { ok: false, detail: "metadata has too many certificates" };
  return { ok: true, metadata: { entityId, ssoUrl, signingCerts } };
}
