import { describe, expect, test } from "bun:test";
import { parseExtCapability } from "../src/ext-grants";

const hostFs = (path: string) => parseExtCapability(`host.fs:${path}`);

describe("host.fs path grammar", () => {
  const rejected = [
    "//",
    "/.",
    "~/.",
    "~/..",
    "/..",
    "/a/.",
    "/a/..",
    "/a/./b",
    "/a/../b",
    "/a//b",
    "~//a",
    "/a/b//",
    "/a/...",
    "/a\\",
    "/a\\b",
    "~/a\\..\\b",
    "/a\u0000b",
    "/a\u0000",
    "~/\u0000",
    "~",
    "~user/a",
    "./a",
    "a/b",
    "",
    `/${"a".repeat(1024)}`,
  ];
  for (const path of rejected)
    test(`rejects ${JSON.stringify(path)}`, () =>
      expect(hostFs(path).ok).toBe(false));

  const accepted = [
    "/srv",
    "/srv/",
    "/Users/me/src",
    "~/notes",
    "~/notes/",
    "/a/.hidden",
    "/a/b.c",
  ];
  for (const path of accepted)
    test(`accepts ${JSON.stringify(path)}`, () => {
      const parsed = hostFs(path);
      expect(parsed).toEqual({
        ok: true,
        capability: { kind: "host.fs", path },
      });
    });
});
