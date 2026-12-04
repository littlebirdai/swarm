import { describe, expect, test } from "bun:test";
import { scrubSecretPaths } from "../src/scrub-secret-paths";

describe("scrubSecretPaths", () => {
  test("scrubSecretPaths names every secret path by its shape and leaves the rest alone", () => {
    const cases: Array<[string, string]> = [
      ["/share/doc/abc123", "/share/doc/:token"],
      ["/share/abc123def", "/share/:token"],
      ["/share/abcdef", "/share/:token"],
      [
        "https://swarm.littlebird.ai/meet/g0lden?x=1#y",
        "https://swarm.littlebird.ai/meet/:token?x=1#y",
      ],
      [
        "https://swarm.littlebird.ai/a/pub-slug",
        "https://swarm.littlebird.ai/a/:token",
      ],
      [
        'a:href="/join/inv1te"nth-child="2"',
        'a:href="/join/:token"nth-child="2"',
      ],
      ["/share/call/:token", "/share/call/:token"],
      ["/repo/acme/web/blob/main/a/b.ts", "/repo/acme/web/blob/main/a/b.ts"],
      ["/calls/cl-42?t=90", "/calls/cl-42?t=90"],
      ["/documentation/guides/calls", "/documentation/guides/calls"],
    ];
    for (const [input, out] of cases) expect(scrubSecretPaths(input)).toBe(out);
  });
});
