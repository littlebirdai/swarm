import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { resolveSiteUrl } from "./types.js";

describe("resolveSiteUrl", () => {
  test("prefers convex_site_url from config over env and convex_url", () => {
    expect(
      resolveSiteUrl(
        {
          convex_url: "https://demo.convex.cloud",
          convex_site_url: "http://127.0.0.1:3211/",
        },
        { CONVEX_SITE_URL: "http://127.0.0.1:9999" },
      ),
    ).toBe("http://127.0.0.1:3211");
  });

  test("falls back to CONVEX_SITE_URL env var when config has no convex_site_url", () => {
    expect(
      resolveSiteUrl(
        { convex_url: "http://127.0.0.1:3210" },
        { CONVEX_SITE_URL: "http://127.0.0.1:3211/" },
      ),
    ).toBe("http://127.0.0.1:3211");
  });

  test("ignores blank convex_site_url and blank CONVEX_SITE_URL", () => {
    expect(
      resolveSiteUrl(
        { convex_url: "https://demo.convex.cloud/", convex_site_url: "   " },
        { CONVEX_SITE_URL: "  " },
      ),
    ).toBe("https://demo.convex.site");
  });

  test("derives .site from .cloud when neither override is set", () => {
    expect(
      resolveSiteUrl({ convex_url: "https://demo.convex.cloud" }, {}),
    ).toBe("https://demo.convex.site");
  });

  test("accepts a raw convexUrl string and honors CONVEX_SITE_URL", () => {
    expect(
      resolveSiteUrl("http://127.0.0.1:3210", {
        CONVEX_SITE_URL: "http://127.0.0.1:3211",
      }),
    ).toBe("http://127.0.0.1:3211");
    expect(resolveSiteUrl("https://demo.convex.cloud", {})).toBe(
      "https://demo.convex.site",
    );
  });

  test("returns empty string when config is missing and no env is set", () => {
    expect(resolveSiteUrl(null, {})).toBe("");
    expect(resolveSiteUrl(undefined, {})).toBe("");
    expect(resolveSiteUrl({}, {})).toBe("");
  });

  test("ignores non-string convex_site_url values from stubbed config objects", () => {
    const stubbed = new Proxy(
      { convex_url: "https://demo.convex.cloud" },
      {
        get(target, prop, receiver) {
          if (prop in target) return Reflect.get(target, prop, receiver);
          return () => {};
        },
      },
    );
    expect(resolveSiteUrl(stubbed, {})).toBe("https://demo.convex.site");
  });
});

describe("convex-proxy Caddyfile", () => {
  test("routes /edge/v1/* to the HTTP-actions upstream", () => {
    const caddyfile = readFileSync(
      resolve(import.meta.dir, "../../../../infra/convex-proxy/Caddyfile"),
      "utf8",
    );
    expect(caddyfile).toMatch(
      /handle \/edge\/v1\/\* \{\s*reverse_proxy \{\$CONVEX_SITE_UPSTREAM\}\s*\}/,
    );
  });
});
