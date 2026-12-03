import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(import.meta.dir, "../src");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

const FORBIDDEN: [string, RegExp][] = [
  ["a web app import", /from\s+["'](?:@\/|@codecast\/web\b|(?:\.\.\/)+apps\/)/],
  ["a self import", /from\s+["']@codecast\/client-store\b/],
  ["import.meta", /\bimport\.meta\b/],
  ["the desktop shell global", /__CODECAST_ELECTRON__/],
  ["Effect", /from\s+["']effect(?:\/|["'])/],
  [
    "a browser storage driver",
    /from\s+["'](?:dexie|idb|expo-sqlite|@sqlite\.org\/[^"']+|wa-sqlite)["']/,
  ],
  ["the Sentry SDK", /from\s+["']@sentry\//],
];

describe("client store sources", () => {
  test("import no platform code", () => {
    const found: string[] = [];
    for (const file of sources(SRC)) {
      const text = readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("//"))
        .join("\n");
      for (const [what, pattern] of FORBIDDEN)
        if (pattern.test(text)) found.push(`${relative(SRC, file)}: ${what}`);
    }
    expect(found).toEqual([]);
  });
});
