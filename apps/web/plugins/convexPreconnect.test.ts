import { describe, expect, test } from "bun:test";
import { FALLBACK_CONVEX_URL } from "@codecast/network/convex-url";
import { DEFAULT_CONVEX_URL } from "./convexPreconnect";

describe("Convex preconnect", () => {
  test("hints the deployment the app connects to when the build sets none", () => {
    expect(DEFAULT_CONVEX_URL).toBe(FALLBACK_CONVEX_URL);
  });
});
