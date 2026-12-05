import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { checkRatchet, parseAllowlist, type RatchetSpec } from "../src/index";

const ROOT = resolve(import.meta.dir, "../../..");
const BASELINE = join(import.meta.dir, "../no-codecast-baseline.txt");
const SELF = relative(ROOT, import.meta.path)
  .split("\\")
  .join("/");
const PIN = 1462;
const NAME = /codecast/gi;

const EXCLUDED_FILES = new Set([
  "bun.lock",
  "lint-baseline.json",
  "packages/ratchet/no-codecast-baseline.txt",
  "scripts/swarm-production-drops.json",
]);
const EXCLUDED_PREFIXES = ["docs/archive/"];
const EXCLUDED_SEGMENTS = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  ".next",
  ".expo",
  ".turbo",
]);
const BINARY = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "avif",
  "ico",
  "icns",
  "pdf",
  "woff",
  "woff2",
  "ttf",
  "otf",
  "mp3",
  "mp4",
  "m4a",
  "mov",
  "webm",
  "wav",
  "zip",
  "gz",
  "tgz",
  "tar",
  "p12",
  "car",
  "sqlite",
  "db",
  "jar",
  "riv",
  "lottie",
]);

export function isScanned(rel: string): boolean {
  if (EXCLUDED_FILES.has(rel)) return false;
  if (EXCLUDED_PREFIXES.some((prefix) => rel.startsWith(prefix))) return false;
  const segments = rel.split("/");
  if (segments.some((segment) => EXCLUDED_SEGMENTS.has(segment))) return false;
  const name = segments[segments.length - 1] ?? "";
  const dot = name.lastIndexOf(".");
  return dot === -1 || !BINARY.has(name.slice(dot + 1).toLowerCase());
}

export function countName(source: string): number {
  if (source.includes("\0")) return 0;
  return source.match(NAME)?.length ?? 0;
}

function isFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

function repoFiles(root: string): string[] {
  return execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: root, maxBuffer: 256 * 1024 * 1024 },
  )
    .toString("utf8")
    .split("\0")
    .filter((rel) => rel && isScanned(rel) && isFile(join(root, rel)));
}

function spec(
  root: string,
  allowlist: string,
  pin: number,
  files: (root: string) => readonly string[],
): RatchetSpec {
  return {
    name: "codecast name",
    root,
    files,
    exempt: (rel) => rel === SELF,
    count: countName,
    allowlist,
    pin,
    fix: "Write Swarm or swarm instead. Keep the old name only where a legacy reader needs it, and lower that file's count.",
    pruneCommand:
      "RATCHET_PRUNE=1 bun test packages/ratchet/test/no-codecast.ratchet.test.ts",
    minScanned: 1,
    shrinkFloor: 1,
  };
}

test("the old product name only goes away", () => {
  const result = checkRatchet({
    ...spec(ROOT, BASELINE, PIN, repoFiles),
    write: process.env.RATCHET_PRUNE === "1" ? "prune" : undefined,
  });
  expect(result.scanned).toBeGreaterThan(5000);
  expect(result.problems).toEqual([]);
});

describe("the codecast name scan", () => {
  const roots: string[] = [];

  function fixture(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), "no-codecast-"));
    roots.push(root);
    for (const [rel, body] of Object.entries(files)) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), body);
    }
    return root;
  }

  function run(root: string, baseline: string, pin: number, files: string[]) {
    const allowlist = join(root, "baseline.txt");
    writeFileSync(allowlist, baseline);
    return checkRatchet(
      spec(root, allowlist, pin, () => files.filter(isScanned)),
    );
  }

  afterEach(() => {
    for (const root of roots.splice(0))
      rmSync(root, { recursive: true, force: true });
  });

  test("counts every spelling of the name", () => {
    expect(
      countName("Codecast, codecast.sh, CODECAST_URL, isCodecastDir"),
    ).toBe(4);
    expect(countName("swarm only")).toBe(0);
  });

  test("a new file that names codecast fails", () => {
    const root = fixture({ "apps/new.ts": "const a = 'codecast';\n" });
    const result = run(root, "", 0, ["apps/new.ts"]);
    expect(result.problems).toHaveLength(2);
    expect(result.problems[0]).toContain("apps/new.ts newly breaks this rule");
  });

  test("a listed file at its count is clean, and may not grow", () => {
    const root = fixture({ "a.md": "Codecast\n" });
    expect(run(root, "a.md 1\n", 1, ["a.md"]).problems).toEqual([]);
    writeFileSync(join(root, "a.md"), "Codecast codecast\n");
    expect(run(root, "a.md 1\n", 1, ["a.md"]).problems[0]).toContain(
      "went from 1 to 2",
    );
  });

  test("a listed file whose count came down must be pruned", () => {
    const root = fixture({ "a.md": "codecast\n" });
    const problems = run(root, "a.md 2\n", 1, ["a.md"]).problems;
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("came down from 2 to 1");
  });

  test("excluded paths, binaries and archived docs are not scanned", () => {
    const files = {
      "docs/archive/old.md": "codecast\n",
      "bun.lock": "codecast\n",
      "apps/web/node_modules/x/index.js": "codecast\n",
      "apps/web/public/logo.png": "codecast\n",
      "apps/web/data.bin": "codecast\0\n",
      "README.md": "Swarm\n",
    };
    const root = fixture(files);
    const result = run(root, "", 0, Object.keys(files));
    expect(result.offenders).toEqual([]);
    expect(result.problems).toEqual([]);
  });

  test("a prune lowers counts and drops clean files, and adds nothing", () => {
    const root = fixture({ "a.md": "codecast\n", "b.md": "swarm\n" });
    const allowlist = join(root, "baseline.txt");
    writeFileSync(allowlist, "a.md 3\nb.md 1\n");
    const pruned = checkRatchet({
      ...spec(root, allowlist, 1, () => ["a.md", "b.md"]),
      write: "prune",
    });
    expect(pruned.problems).toEqual([]);
    expect([...parseAllowlist(readFileSync(allowlist, "utf8"))]).toEqual([
      ["a.md", { value: 1, note: undefined }],
    ]);
  });
});
