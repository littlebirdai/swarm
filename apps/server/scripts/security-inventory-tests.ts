import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const TEST_ROOTS = ["packages", "apps/server", "apps/web", "apps/cli"];
const SKIP_DIRS = new Set([
  "node_modules",
  "_generated",
  ".git",
  "dist",
  "build",
  "out",
  "ios",
  "android",
  ".expo",
  ".vite",
  "coverage",
  ".codecast",
  "worktrees",
]);
const REFERENCE =
  /\b(?:api|anyApi)\.([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+)|["']([A-Za-z0-9_/]+:[A-Za-z0-9_]+)["']/g;

function collectTests(dir: string, into: string[]) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const path = join(dir, entry);
    let stat;
    try {
      stat = statSync(path);
    } catch {
      continue;
    }
    if (stat.isDirectory()) collectTests(path, into);
    else if (/\.test\.tsx?$/.test(entry)) into.push(path);
  }
}

export function testReferenceIndex(repo: string) {
  const files: string[] = [];
  for (const root of TEST_ROOTS) collectTests(join(repo, root), files);
  const index = new Map<string, Set<string>>();
  for (const file of files) {
    const rel = relative(repo, file);
    const source = readFileSync(file, "utf8");
    REFERENCE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = REFERENCE.exec(source))) {
      const key = match[1] ?? match[2]!;
      if (!index.has(key)) index.set(key, new Set());
      index.get(key)!.add(rel);
    }
  }
  return index;
}
