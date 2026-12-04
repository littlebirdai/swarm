import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { basename, join, relative } from "node:path";

const SRC = join(import.meta.dir, "../src");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

const FORBIDDEN: [string, RegExp][] = [
  ["a web app import", /from\s+["'](?:@\/|@codecast\/web\b|(?:\.\.\/)+apps\/)/],
  ["a self import", /from\s+["']@codecast\/client-models\b/],
  [
    "a React import",
    /from\s+["'](?:react|react-dom|react-native)(?:\/[^"']*)?["']/,
  ],
  ["an icon library", /from\s+["']lucide-react["']/],
  ["a client hook", /from\s+["']@codecast\/client-hooks\b/],
  ["import.meta", /\bimport\.meta\b/],
  ["Effect", /from\s+["']effect(?:\/|["'])/],
  ["browser storage", /\b(?:localStorage|sessionStorage)\b/],
];

describe("client model sources", () => {
  test("import no app, React or platform code", () => {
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

  test("use kebab-case file names and no JSX", () => {
    const wrong = sources(SRC)
      .map((file) => relative(SRC, file))
      .filter(
        (file) =>
          file.endsWith(".tsx") ||
          !/^[a-z0-9-]+$/.test(
            basename(file).replace(/(\.generated)?\.ts$/, ""),
          ),
      );
    expect(wrong).toEqual([]);
  });

  test("export every source file", () => {
    const pkg = JSON.parse(
      readFileSync(join(import.meta.dir, "../package.json"), "utf8"),
    ) as { exports: Record<string, string> };
    const exported = new Set(Object.values(pkg.exports));
    const missing = sources(SRC)
      .map((file) => `./src/${relative(SRC, file)}`)
      .filter((file) => !exported.has(file));
    expect(missing).toEqual([]);
  });
});
