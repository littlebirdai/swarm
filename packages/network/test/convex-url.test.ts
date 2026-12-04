import { describe, expect, test } from "bun:test";
import { MEDIA_ORIGIN } from "@swarm/pages/castPlayer";
import {
  FALLBACK_CONVEX_URL,
  convexOrigin,
  isTrustedImageSrc,
  isTrustedVideoSrc,
  resolveConvexUrl,
  srcOrigin,
} from "../src/convex-url";

const ORIGIN = "https://convex.example.test";

describe("resolveConvexUrl", () => {
  test("keeps an absolute http or https url", () => {
    expect(resolveConvexUrl("https://dev.example.test")).toBe(
      "https://dev.example.test",
    );
    expect(resolveConvexUrl("http://127.0.0.1:3210")).toBe(
      "http://127.0.0.1:3210",
    );
    expect(resolveConvexUrl("HTTPS://DEV.EXAMPLE.TEST:8443/")).toBe(
      "HTTPS://DEV.EXAMPLE.TEST:8443/",
    );
    expect(resolveConvexUrl("https://dev.example.test/api?v=1#top")).toBe(
      "https://dev.example.test/api?v=1#top",
    );
  });

  test("falls back for a missing, empty, relative or non-http value", () => {
    for (const raw of [
      undefined,
      null,
      "",
      42,
      "convex.swarm.littlebird.ai",
      "/api",
      "wss://convex.example.test",
      "file:///tmp/convex",
      "https://",
      "https:// spaced",
      "https://?foo",
      "https://#bar",
      "https://a.test bad",
      "https://a.test/path with space",
    ])
      expect(resolveConvexUrl(raw)).toBe(FALLBACK_CONVEX_URL);
  });
});

describe("convexOrigin", () => {
  test("strips the path, query and hash and lowercases", () => {
    expect(convexOrigin("https://Convex.Example.TEST/api?x=1#y")).toBe(ORIGIN);
    expect(convexOrigin("http://127.0.0.1:3210")).toBe("http://127.0.0.1:3210");
    expect(convexOrigin(FALLBACK_CONVEX_URL)).toBe(FALLBACK_CONVEX_URL);
  });
});

describe("srcOrigin", () => {
  test("reads the origin of an absolute http url without new URL", () => {
    expect(srcOrigin("https://A.test/x.png")).toBe("https://a.test");
    expect(srcOrigin("https://a.test?x")).toBe("https://a.test");
    expect(srcOrigin("https://a.test")).toBe("https://a.test");
    expect(srcOrigin("/relative.png")).toBeNull();
    expect(srcOrigin("//a.test/x.png")).toBeNull();
    expect(srcOrigin("javascript:alert(1)")).toBeNull();
  });
});

describe("isTrustedImageSrc", () => {
  test("trusts data uris and the given origin only", () => {
    expect(isTrustedImageSrc("data:image/png;base64,AAAA", ORIGIN)).toBe(true);
    expect(isTrustedImageSrc(`${ORIGIN}/api/storage/abc`, ORIGIN)).toBe(true);
    expect(
      isTrustedImageSrc("https://CONVEX.example.test/api/storage/abc", ORIGIN),
    ).toBe(true);
    expect(isTrustedImageSrc("https://evil.test/px?c=secret", ORIGIN)).toBe(
      false,
    );
    expect(
      isTrustedImageSrc("https://convex.example.test.evil.test/x", ORIGIN),
    ).toBe(false);
    expect(
      isTrustedImageSrc("https://convex.example.test@evil.test/x", ORIGIN),
    ).toBe(false);
    expect(isTrustedImageSrc("/local.png", ORIGIN)).toBe(false);
  });
});

describe("isTrustedVideoSrc", () => {
  test("trusts a video on the given origin or the media origin", () => {
    expect(isTrustedVideoSrc(`${ORIGIN}/clip.mp4`, ORIGIN)).toBe(true);
    expect(isTrustedVideoSrc(`${MEDIA_ORIGIN}/a/clip.webm?t=1`, ORIGIN)).toBe(
      true,
    );
    expect(isTrustedVideoSrc("https://evil.test/clip.mp4", ORIGIN)).toBe(false);
    expect(isTrustedVideoSrc(`${ORIGIN}/image.png`, ORIGIN)).toBe(false);
    expect(isTrustedVideoSrc("data:video/mp4;base64,AAAA", ORIGIN)).toBe(false);
  });
});
