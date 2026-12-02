import { afterEach, describe, expect, test } from "bun:test";
import {
  SsoIdpError,
  discoverOidc,
  exchangeOidcCode,
  fetchOidcKeySet,
} from "./oidc-client.effects";
import { fakeNetwork } from "../../../test-helpers/sso-idp.testkit";

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

async function failureOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (err) {
    if (err instanceof SsoIdpError) return `${err.failure}: ${err.message}`;
    throw err;
  }
  return "accepted";
}

const BAD = [
  "http://idp.acme.dev/x",
  "https://user:pw@idp.acme.dev/x",
  "https://idp.acme.dev/x#frag",
  "https://10.0.0.5/x",
  "https://[::1]/x",
  "https://localhost/x",
];

describe("IdP fetches apply the SSO endpoint rule", () => {
  for (const url of BAD)
    test(`refuses ${url} before any request`, async () => {
      const net = fakeNetwork(() => Response.json({ keys: [{ kty: "RSA" }] }));
      restore = net.restore;
      expect(await failureOf(() => fetchOidcKeySet(url))).toStartWith(
        "idp_unreachable",
      );
      expect(await failureOf(() => discoverOidc(url))).toStartWith(
        "idp_unreachable",
      );
      expect(
        await failureOf(() =>
          exchangeOidcCode(
            {
              authorizationEndpoint: "https://idp.acme.dev/a",
              tokenEndpoint: url,
              jwksUri: "https://idp.acme.dev/k",
            },
            {
              code: "c",
              codeVerifier: "v",
              clientId: "id",
              clientSecret: "secret",
              redirectUri: "https://convex.codecast.test/cb",
            },
          ),
        ),
      ).toStartWith("idp_unreachable");
      expect(net.calls).toEqual([]);
    });

  test("a public https key set is fetched", async () => {
    const net = fakeNetwork(() => Response.json({ keys: [{ kty: "RSA" }] }));
    restore = net.restore;
    expect(await fetchOidcKeySet("https://idp.acme.dev/keys")).toEqual({
      keys: [{ kty: "RSA" }],
    });
  });
});
