import { SignedXml } from "xml-crypto";
import type {
  SamlAssertionFields,
  SsoSignInFailure,
} from "@codecast/policy/sso-sign-in";
import {
  XMLDSIG_NS,
  childElements,
  parseSamlXml,
  samlXmlRefusal,
  textOf,
} from "./saml-metadata.rules";

export const SAML_PROTOCOL_NS = "urn:oasis:names:tc:SAML:2.0:protocol";
export const SAML_ASSERTION_NS = "urn:oasis:names:tc:SAML:2.0:assertion";
const STATUS_SUCCESS = "urn:oasis:names:tc:SAML:2.0:status:Success";
const BEARER = "urn:oasis:names:tc:SAML:2.0:cm:bearer";
const EXC_C14N = "http://www.w3.org/2001/10/xml-exc-c14n#";
const ENVELOPED = "http://www.w3.org/2000/09/xmldsig#enveloped-signature";

const SIGNATURE_ALGORITHMS = [
  "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256",
  "http://www.w3.org/2001/04/xmldsig-more#rsa-sha512",
];
const DIGEST_ALGORITHMS = [
  "http://www.w3.org/2001/04/xmlenc#sha256",
  "http://www.w3.org/2001/04/xmlenc#sha512",
];
const TRANSFORMS = [EXC_C14N, ENVELOPED];
const EMAIL_ATTRIBUTES = [
  "email",
  "mail",
  "emailaddress",
  "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress",
  "urn:oid:0.9.2342.19200300.100.1.3",
];

export type SamlResponseCheck =
  | { ok: true; fields: SamlAssertionFields }
  | { ok: false; failure: SsoSignInFailure; detail: string };

const refuse = (
  failure: SsoSignInFailure,
  detail: string,
): SamlResponseCheck => ({ ok: false, failure, detail });

function time(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function descendants(root: Element, ns: string, localName: string): Element[] {
  const list = root.getElementsByTagNameNS(ns, localName);
  const out: Element[] = [];
  for (let i = 0; i < list.length; i++) out.push(list.item(i)!);
  return out;
}

function signatureAlgorithmsRefusal(signature: Element): string | null {
  const signedInfo = childElements(signature, XMLDSIG_NS, "SignedInfo")[0];
  if (!signedInfo) return "the signature has no SignedInfo";
  const method = childElements(signedInfo, XMLDSIG_NS, "SignatureMethod")[0];
  if (!SIGNATURE_ALGORITHMS.includes(method?.getAttribute("Algorithm") ?? ""))
    return "the signature algorithm is not allowed";
  const c14n = childElements(
    signedInfo,
    XMLDSIG_NS,
    "CanonicalizationMethod",
  )[0];
  if (c14n?.getAttribute("Algorithm") !== EXC_C14N)
    return "the canonicalization algorithm is not allowed";
  const references = childElements(signedInfo, XMLDSIG_NS, "Reference");
  if (references.length !== 1) return "the signature must have one reference";
  const reference = references[0]!;
  const digest = childElements(reference, XMLDSIG_NS, "DigestMethod")[0];
  if (!DIGEST_ALGORITHMS.includes(digest?.getAttribute("Algorithm") ?? ""))
    return "the digest algorithm is not allowed";
  for (const transforms of childElements(reference, XMLDSIG_NS, "Transforms"))
    for (const transform of childElements(transforms, XMLDSIG_NS, "Transform"))
      if (!TRANSFORMS.includes(transform.getAttribute("Algorithm") ?? ""))
        return "a signature transform is not allowed";
  return null;
}

function verifiedElement(
  xml: string,
  signature: Element,
  signedId: string,
  certs: readonly string[],
): string | null {
  const references = childElements(
    childElements(signature, XMLDSIG_NS, "SignedInfo")[0]!,
    XMLDSIG_NS,
    "Reference",
  );
  if (references[0]?.getAttribute("URI") !== `#${signedId}`) return null;
  for (const cert of certs) {
    const sig = new SignedXml({
      publicCert: cert,
      getCertFromKeyInfo: () => null,
    });
    sig.loadSignature(signature);
    let valid = false;
    try {
      valid = sig.checkSignature(xml);
    } catch {
      valid = false;
    }
    if (!valid) continue;
    const signed = sig.getSignedReferences();
    if (signed.length === 1) return signed[0]!;
  }
  return null;
}

function uniqueIds(root: Element): boolean {
  const seen = new Set<string>();
  const all = root.getElementsByTagName("*");
  for (let i = -1; i < all.length; i++) {
    const id = (i < 0 ? root : all.item(i)!).getAttribute("ID");
    if (!id) continue;
    if (seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

function assertionFields(
  assertion: Element,
  response: Element,
): SamlAssertionFields {
  const subject = childElements(assertion, SAML_ASSERTION_NS, "Subject")[0];
  const confirmation = subject
    ? childElements(subject, SAML_ASSERTION_NS, "SubjectConfirmation").find(
        (el) => el.getAttribute("Method") === BEARER,
      )
    : undefined;
  const data = confirmation
    ? childElements(
        confirmation,
        SAML_ASSERTION_NS,
        "SubjectConfirmationData",
      )[0]
    : undefined;
  const conditions = childElements(
    assertion,
    SAML_ASSERTION_NS,
    "Conditions",
  )[0];
  const audiences = conditions
    ? childElements(
        conditions,
        SAML_ASSERTION_NS,
        "AudienceRestriction",
      ).flatMap((restriction) =>
        childElements(restriction, SAML_ASSERTION_NS, "Audience")
          .map((el) => textOf(el))
          .filter((a): a is string => !!a),
      )
    : [];
  let email: string | null = null;
  for (const statement of childElements(
    assertion,
    SAML_ASSERTION_NS,
    "AttributeStatement",
  ))
    for (const attribute of childElements(
      statement,
      SAML_ASSERTION_NS,
      "Attribute",
    )) {
      const name = (attribute.getAttribute("Name") ?? "").toLowerCase();
      if (email === null && EMAIL_ATTRIBUTES.includes(name))
        email = textOf(
          childElements(attribute, SAML_ASSERTION_NS, "AttributeValue")[0],
        );
    }
  const status = childElements(response, SAML_PROTOCOL_NS, "Status")[0];
  const statusCode = status
    ? childElements(status, SAML_PROTOCOL_NS, "StatusCode")[0]
    : undefined;
  return {
    statusSuccess: statusCode?.getAttribute("Value") === STATUS_SUCCESS,
    responseInResponseTo: response.getAttribute("InResponseTo") || null,
    responseDestination: response.getAttribute("Destination") || null,
    issuer: textOf(childElements(assertion, SAML_ASSERTION_NS, "Issuer")[0]),
    assertionId: assertion.getAttribute("ID") || null,
    audiences,
    recipient: data?.getAttribute("Recipient") || null,
    confirmationInResponseTo: data?.getAttribute("InResponseTo") || null,
    confirmationNotOnOrAfter: time(data?.getAttribute("NotOnOrAfter")),
    notBefore: time(conditions?.getAttribute("NotBefore")),
    notOnOrAfter: time(conditions?.getAttribute("NotOnOrAfter")),
    nameId: subject
      ? textOf(childElements(subject, SAML_ASSERTION_NS, "NameID")[0])
      : null,
    email,
  };
}

export function verifySamlResponse(
  base64Response: string,
  certs: readonly string[],
): SamlResponseCheck {
  if (certs.length === 0)
    return refuse("signature_invalid", "no IdP certificate is configured");
  let xml: string;
  try {
    xml = Buffer.from(base64Response, "base64").toString("utf8");
  } catch {
    return refuse("invalid_response", "the response is not base64");
  }
  const xmlRefusal = samlXmlRefusal(xml);
  if (xmlRefusal) return refuse("invalid_response", xmlRefusal);
  const doc = parseSamlXml(xml);
  const response = doc?.documentElement;
  if (
    !response ||
    response.namespaceURI !== SAML_PROTOCOL_NS ||
    response.localName !== "Response"
  )
    return refuse("invalid_response", "the response is not a SAML Response");
  if (!uniqueIds(response))
    return refuse("invalid_response", "the response repeats an ID");
  if (descendants(response, SAML_ASSERTION_NS, "EncryptedAssertion").length)
    return refuse("invalid_response", "encrypted assertions are not supported");
  const assertions = descendants(response, SAML_ASSERTION_NS, "Assertion");
  if (assertions.length !== 1)
    return refuse("invalid_response", "the response must hold one assertion");
  const outerAssertion = assertions[0]!;
  if (outerAssertion.parentNode !== response)
    return refuse("invalid_response", "the assertion is not in the response");

  const assertionSignature = childElements(
    outerAssertion,
    XMLDSIG_NS,
    "Signature",
  );
  const responseSignature = childElements(response, XMLDSIG_NS, "Signature");
  const [signature, signedRoot] =
    assertionSignature.length === 1
      ? [assertionSignature[0]!, outerAssertion]
      : responseSignature.length === 1 && assertionSignature.length === 0
        ? [responseSignature[0]!, response]
        : [null, null];
  if (!signature || !signedRoot)
    return refuse("signature_invalid", "the response must carry one signature");
  const algorithmRefusal = signatureAlgorithmsRefusal(signature);
  if (algorithmRefusal) return refuse("signature_invalid", algorithmRefusal);
  const signedId = signedRoot.getAttribute("ID");
  if (!signedId)
    return refuse("signature_invalid", "the signed element has no ID");
  const signedXml = verifiedElement(xml, signature, signedId, certs);
  if (!signedXml)
    return refuse("signature_invalid", "the signature does not verify");

  const signedDoc = parseSamlXml(signedXml)?.documentElement;
  if (!signedDoc)
    return refuse("invalid_response", "the signed content does not parse");
  if (signedRoot === response) {
    const inner = childElements(signedDoc, SAML_ASSERTION_NS, "Assertion");
    if (signedDoc.localName !== "Response" || inner.length !== 1)
      return refuse("invalid_response", "the signed response has no assertion");
    return { ok: true, fields: assertionFields(inner[0]!, signedDoc) };
  }
  if (
    signedDoc.namespaceURI !== SAML_ASSERTION_NS ||
    signedDoc.localName !== "Assertion"
  )
    return refuse("invalid_response", "the signed content is not an assertion");
  return { ok: true, fields: assertionFields(signedDoc, response) };
}
