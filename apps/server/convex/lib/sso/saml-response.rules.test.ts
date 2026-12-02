import { describe, expect, test } from "bun:test";
import { sign } from "node:crypto";
import { DOMParser } from "@xmldom/xmldom";
import { ExclusiveCanonicalization, SignedXml } from "xml-crypto";
import { verifySamlResponse } from "./saml-response.rules";
import { parseSamlIdpMetadata } from "./saml-metadata.rules";
import {
  b64,
  rsaKeyPair,
  samlAssertionXml,
  samlResponseXml,
  signXml,
} from "../../../test-helpers/sso-idp.testkit";

const idp = rsaKeyPair();
const other = rsaKeyPair();
const base = { inResponseTo: "_req1" };

function failure(xml: string, certs = [idp.publicPem]) {
  const result = verifySamlResponse(b64(xml), certs);
  return result.ok ? "ok" : result.failure;
}

const RSA_SHA1 = "http://www.w3.org/2000/09/xmldsig#rsa-sha1";

function sha1Downgrade(): string {
  const signed = signXml(samlResponseXml(base), idp.privatePem, "Assertion");
  const doc = new DOMParser().parseFromString(signed, "text/xml");
  const signedInfo = doc.getElementsByTagNameNS(
    "http://www.w3.org/2000/09/xmldsig#",
    "SignedInfo",
  )[0]!;
  const canonical = new ExclusiveCanonicalization().process(
    signedInfo as any,
    {},
  ) as string;
  const value = sign("sha1", Buffer.from(canonical), idp.privatePem).toString(
    "base64",
  );
  return signed
    .replace(
      /<SignatureValue>[^<]*<\/SignatureValue>/,
      `<SignatureValue>${value}</SignatureValue>`,
    )
    .replace(
      "<SignedInfo>",
      `<Object><SignatureMethod Algorithm="${RSA_SHA1}"/></Object><SignedInfo>`,
    );
}

function smuggledCanonicalization(algorithm: string): string {
  return signXml(samlResponseXml(base), idp.privatePem, "Assertion").replace(
    "<SignedInfo>",
    `<Object><CanonicalizationMethod Algorithm="${algorithm}"/></Object><SignedInfo>`,
  );
}

describe("SAML response signature", () => {
  test("a SHA-1 signature behind a smuggled SignatureMethod is refused", () => {
    const forged = sha1Downgrade();
    const stock = new SignedXml({
      publicCert: idp.publicPem,
      getCertFromKeyInfo: () => null,
    });
    const doc = new DOMParser().parseFromString(forged, "text/xml");
    stock.loadSignature(
      doc.getElementsByTagNameNS(
        "http://www.w3.org/2000/09/xmldsig#",
        "Signature",
      )[0] as any,
    );
    expect(stock.signatureAlgorithm).toBe(RSA_SHA1);
    expect(stock.checkSignature(forged)).toBe(true);
    expect(failure(forged)).toBe("signature_invalid");
  });

  for (const algorithm of [
    "http://www.w3.org/TR/2001/REC-xml-c14n-20010315",
    "http://www.w3.org/2001/10/xml-exc-c14n#WithComments",
  ])
    test(`a smuggled CanonicalizationMethod ${algorithm} is refused`, () => {
      expect(failure(smuggledCanonicalization(algorithm))).toBe(
        "signature_invalid",
      );
    });

  test("every AudienceRestriction must name the audience", () => {
    const xml = samlResponseXml(base).replace(
      "</saml:AudienceRestriction>",
      "</saml:AudienceRestriction><saml:AudienceRestriction><saml:Audience>https://other.example/sp</saml:Audience></saml:AudienceRestriction>",
    );
    const result = verifySamlResponse(
      b64(signXml(xml, idp.privatePem, "Assertion")),
      [idp.publicPem],
    );
    expect(result).toMatchObject({ ok: true, fields: { audiences: [] } });
    const both = samlResponseXml(base).replace(
      "</saml:AudienceRestriction>",
      "</saml:AudienceRestriction><saml:AudienceRestriction><saml:Audience>https://convex.codecast.test/auth/sso/saml/metadata</saml:Audience><saml:Audience>https://other.example/sp</saml:Audience></saml:AudienceRestriction>",
    );
    expect(
      verifySamlResponse(b64(signXml(both, idp.privatePem, "Assertion")), [
        idp.publicPem,
      ]),
    ).toMatchObject({
      ok: true,
      fields: {
        audiences: ["https://convex.codecast.test/auth/sso/saml/metadata"],
      },
    });
  });

  test("an assertion signed by the IdP yields its fields", () => {
    const result = verifySamlResponse(
      b64(signXml(samlResponseXml(base), idp.privatePem, "Assertion")),
      [other.publicPem, idp.publicPem],
    );
    expect(result).toMatchObject({
      ok: true,
      fields: {
        statusSuccess: true,
        issuer: "https://idp.acme.dev/saml",
        assertionId: "_assert1",
        confirmationInResponseTo: "_req1",
        responseInResponseTo: "_req1",
        email: "ada@acme.dev",
      },
    });
  });

  test("a response signed as a whole yields the assertion inside it", () => {
    const result = verifySamlResponse(
      b64(signXml(samlResponseXml(base), idp.privatePem, "Response")),
      [idp.publicPem],
    );
    expect(result).toMatchObject({
      ok: true,
      fields: { email: "ada@acme.dev" },
    });
  });

  test("a signature by another key is refused", () => {
    expect(
      failure(signXml(samlResponseXml(base), other.privatePem, "Assertion")),
    ).toBe("signature_invalid");
  });

  test("no configured certificate refuses every response", () => {
    expect(
      failure(signXml(samlResponseXml(base), idp.privatePem, "Assertion"), []),
    ).toBe("signature_invalid");
  });

  test("an edit after signing is refused", () => {
    const signed = signXml(samlResponseXml(base), idp.privatePem, "Assertion");
    expect(failure(signed.replaceAll("ada@acme.dev", "eve@acme.dev"))).toBe(
      "signature_invalid",
    );
  });

  test("an unsigned response is refused", () => {
    expect(failure(samlResponseXml(base))).toBe("signature_invalid");
  });

  test("SHA-1 signatures are refused", () => {
    expect(
      failure(
        signXml(samlResponseXml(base), idp.privatePem, "Assertion", {
          signature: "http://www.w3.org/2000/09/xmldsig#rsa-sha1",
        }),
      ),
    ).toBe("signature_invalid");
    expect(
      failure(
        signXml(samlResponseXml(base), idp.privatePem, "Assertion", {
          digest: "http://www.w3.org/2000/09/xmldsig#sha1",
        }),
      ),
    ).toBe("signature_invalid");
  });

  test("a signed assertion wrapped beside an injected one is refused", () => {
    const signed = signXml(samlResponseXml(base), idp.privatePem, "Assertion");
    const evil = samlAssertionXml({
      ...base,
      assertionId: "_evil",
      email: "eve@acme.dev",
    });
    expect(
      failure(signed.replace("<samlp:Status>", `${evil}<samlp:Status>`)),
    ).toBe("invalid_response");
  });

  test("a signed assertion moved under an extension is refused", () => {
    const signed = signXml(samlResponseXml(base), idp.privatePem, "Assertion");
    const start = signed.indexOf("<saml:Assertion");
    const end =
      signed.indexOf("</saml:Assertion>") + "</saml:Assertion>".length;
    const assertion = signed.slice(start, end);
    const moved =
      signed.slice(0, start) +
      signed
        .slice(end)
        .replace(
          "</samlp:Response>",
          `<samlp:Extensions>${assertion}</samlp:Extensions></samlp:Response>`,
        );
    expect(failure(moved)).toBe("invalid_response");
  });

  test("a duplicated ID is refused", () => {
    const signed = signXml(samlResponseXml(base), idp.privatePem, "Assertion");
    expect(failure(signed.replace('ID="_resp1"', 'ID="_assert1"'))).toBe(
      "invalid_response",
    );
  });

  test("a DOCTYPE is refused before parsing", () => {
    expect(
      failure(
        `<!DOCTYPE x [<!ENTITY e "x">]>${signXml(samlResponseXml(base), idp.privatePem, "Assertion")}`,
      ),
    ).toBe("invalid_response");
  });

  test("an encrypted assertion is refused", () => {
    expect(
      failure(
        samlResponseXml(
          base,
          '<saml:EncryptedAssertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"/>',
        ),
      ),
    ).toBe("invalid_response");
  });

  test("an encrypted assertion beside a signed one is refused", () => {
    const signed = signXml(samlResponseXml(base), idp.privatePem, "Assertion");
    expect(
      failure(
        signed.replace(
          "</samlp:Response>",
          '<saml:EncryptedAssertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"/></samlp:Response>',
        ),
      ),
    ).toBe("invalid_response");
  });

  test("a document that is not a SAML Response is refused", () => {
    expect(failure("<x/>")).toBe("invalid_response");
    expect(failure("not xml <")).toBe("invalid_response");
  });
});

describe("SAML IdP metadata", () => {
  const cert = "MIIBszCCAVmgAwIBAgIUZ2xvYmFs";
  const metadata = (sso = "https://idp.acme.dev/saml/sso", certs = [cert]) =>
    `<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" entityID="https://idp.acme.dev/saml">` +
    `<md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">` +
    certs
      .map(
        (c) =>
          `<md:KeyDescriptor use="signing"><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${c}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor>`,
      )
      .join("") +
    `<md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="${sso}"/>` +
    `</md:IDPSSODescriptor></md:EntityDescriptor>`;

  test("reads the entity ID, sign-in URL and signing certificates", () => {
    const parsed = parseSamlIdpMetadata(metadata());
    expect(parsed).toMatchObject({
      ok: true,
      metadata: {
        entityId: "https://idp.acme.dev/saml",
        ssoUrl: "https://idp.acme.dev/saml/sso",
      },
    });
    expect(parsed.ok && parsed.metadata.signingCerts[0]).toContain(
      "-----BEGIN CERTIFICATE-----",
    );
  });

  for (const [label, xml] of [
    ["a plain http sign-in URL", metadata("http://idp.acme.dev/sso")],
    ["a private sign-in URL", metadata("https://10.0.0.5/sso")],
    ["no signing certificate", metadata(undefined, [])],
    ["a certificate that is not base64", metadata(undefined, ["!!"])],
    ["a DOCTYPE", `<!DOCTYPE x>${metadata()}`],
    ["another root element", "<x/>"],
  ] as const)
    test(`refuses ${label}`, () => {
      expect(parseSamlIdpMetadata(xml).ok).toBe(false);
    });
});
