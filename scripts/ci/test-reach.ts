#!/usr/bin/env bun
// Which areas each test file of a gated test job can be broken by. A file's
// reach is the area of every file it imports, directly or through other files,
// plus every package directory a file in that closure names in a path while
// also reading the disk: a test that reads `../../../apps/server/convex/schema.ts`
// imports nothing from convex but still breaks when convex changes.
//
// A test file that reaches an area its job does not gate on (JOB_AREAS in
// changed-path-scope.ts) is a crossing test. Its job can be skipped for a
// change that breaks it, so always-run-tests.ts runs every crossing test on
// every change. Tree-wide tests (`*.guard.test.*`, `*.ratchet.test.*`) run
// there too, whatever they reach, because they read source trees by design.
//
// Resolution needs no `bun install`: workspace packages (`@codecast/*`) resolve
// through their package.json, `@platform/*` counts as the platform area without
// being walked, and npm packages are not followed.
//
// `bun scripts/ci/test-reach.ts` prints each job's reach with one example chain
// per area, and its crossing tests.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
  readWorkspaces,
  workspaceDirectories,
  workspaceImport,
} from "../workspace-packages";
import { AREAS, JOB_AREAS, areaOf, type Area } from "./changed-path-scope";

export const TREE_WIDE_TEST =
  /\.(guard|ratchet)\.test\.(ts|tsx|js|jsx|mjs|cjs)$/;

const ROOT = join(import.meta.dir, "..", "..");

export const JOB_TEST_ROOTS: Record<string, string[]> = {
  "test-convex": ["apps/server/convex", "apps/server/scripts"],
  "test-web": ["apps/web"],
  "test-cli": [
    "apps/cli/src",
    "apps/evals/src",
    "tests/codex-driver-parity",
    "tests/e2e-local",
  ],
  "test-shared": [
    ...workspaceDirectories(ROOT, "packages"),
    "apps/relay",
    "tests/relay-grants",
  ],
  "test-mobile": ["apps/mobile"],
  "test-electron": ["apps/desktop"],
  "test-cli-worker-windows": [
    "apps/cli/src/daemon-pool-worker-host-trace.test.ts",
    "apps/cli/src/workers/probe-parent-exit.test.ts",
    "apps/cli/src/workers/host.test.ts",
    "apps/cli/src/workers/protocol.test.ts",
    "apps/cli/src/workerEntries.test.ts",
  ],
};

/**
 * Test files under a job's roots that the job does not run: test-cli's bunfig
 * ignores src/computer/, which the macOS lane runs instead.
 */
export const JOB_TEST_EXCLUDES: Record<string, string[]> = {
  "test-cli": ["apps/cli/src/computer/"],
};

const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  ".vite",
  ".next",
  "build",
  ".turbo",
  "coverage",
  "out",
]);
export const CODE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;
const TEST_FILE = /\.test\.(ts|tsx|js|jsx|mjs|cjs)$/;
export const READS_DISK =
  /\b(readFileSync|readdirSync|readFile|readdir|existsSync|statSync|Bun\.file|Bun\.Glob|new Glob|globSync|scanSync)\b/;

export function testFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) testFiles(full, out);
    } else if (TEST_FILE.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const WORKSPACE_ROOTS = ["apps", "packages", "tests"];
const workspacePaths = WORKSPACE_ROOTS.flatMap((root) =>
  workspaceDirectories(ROOT, root),
);
// Include directories without a manifest, such as the browser extension.
const WORKSPACE_DIRS = new Map(
  workspacePaths.map((dir) => [dir.split("/")[1], dir]),
);
const WORKSPACES = readWorkspaces(ROOT, workspacePaths);

export const PLATFORM_MARKER = join(ROOT, "platform", "packages");

/**
 * Packages whose tsconfig maps `@/*` to the package root (web, mobile). Read
 * here rather than left to bun, because mobile's tsconfig extends a base in
 * node_modules and the contract job runs without an install.
 */
const ROOT_ALIAS_PACKAGES = [...WORKSPACE_DIRS.values()].filter((dir) => {
  const tsconfig = join(ROOT, dir, "tsconfig.json");
  return (
    existsSync(tsconfig) &&
    /"@\/\*"\s*:\s*\[\s*"\.\/\*"/.test(readFileSync(tsconfig, "utf8"))
  );
});

const PATH_ALIASES = new Map(
  [...WORKSPACE_DIRS.values()].map((dir) => {
    const tsconfig = join(ROOT, dir, "tsconfig.json");
    const paths = existsSync(tsconfig)
      ? /"paths"\s*:\s*\{([^}]*)\}/.exec(readFileSync(tsconfig, "utf8"))?.[1]
      : undefined;
    const aliases = [...(paths ?? "").matchAll(/"([^"]+)"\s*:/g)]
      .map((match) => match[1].replace(/\/\*$/, ""))
      .filter((alias) => alias !== "@");
    return [dir, aliases] as const;
  }),
);

function pathAliasesOf(fromFile: string): string[] {
  const workspace = relative(ROOT, fromFile).split("/").slice(0, 2).join("/");
  return PATH_ALIASES.get(workspace) ?? [];
}

function resolveFile(spec: string, fromDir: string): string | null {
  try {
    const resolved = Bun.resolveSync(spec, fromDir);
    return resolved.startsWith("/") &&
      existsSync(resolved) &&
      statSync(resolved).isFile()
      ? resolved
      : null;
  } catch {
    return null;
  }
}

/** The file an import names, or null for builtins and npm packages. */
export function resolveImport(spec: string, fromFile: string): string | null {
  if (spec.startsWith("node:") || spec.startsWith("bun:")) return null;
  if (spec.startsWith("@platform/")) return PLATFORM_MARKER;
  const workspace = workspaceImport(WORKSPACES, spec);
  if (workspace) {
    const { dir, target } = workspace;
    return (target && resolveFile(target, dir)) || join(dir, "package.json");
  }
  if (spec.startsWith("@/")) {
    const workspace = relative(ROOT, fromFile).split("/").slice(0, 2).join("/");
    if (ROOT_ALIAS_PACKAGES.includes(workspace)) {
      const dir = join(ROOT, workspace);
      return resolveFile(join(dir, spec.slice(2)), dir);
    }
  }
  if (
    !spec.startsWith(".") &&
    !spec.startsWith("/") &&
    !pathAliasesOf(fromFile).some(
      (alias) => spec === alias || spec.startsWith(`${alias}/`),
    )
  )
    return null;
  const resolved = resolveFile(spec, dirname(fromFile));
  if (!resolved || resolved.includes("/node_modules/")) return null;
  return resolved;
}

export function importedPath(spec: string, fromFile: string): string | null {
  const workspace = workspaceImport(WORKSPACES, spec);
  if (workspace)
    return workspace.target ? resolve(workspace.dir, workspace.target) : null;
  if (spec.startsWith("@/")) {
    const workspace = relative(ROOT, fromFile).split("/").slice(0, 2).join("/");
    return ROOT_ALIAS_PACKAGES.includes(workspace)
      ? join(ROOT, workspace, spec.slice(2))
      : null;
  }
  if (spec.startsWith(".") || spec.startsWith("/"))
    return resolve(dirname(fromFile), spec);
  return null;
}

const transpilers = new Map<string, Bun.Transpiler>();
function transpilerFor(file: string): Bun.Transpiler {
  const loader = file.endsWith(".tsx")
    ? "tsx"
    : file.endsWith(".jsx")
      ? "jsx"
      : /\.[mc]?js$/.test(file)
        ? "js"
        : "ts";
  let transpiler = transpilers.get(loader);
  if (!transpiler) {
    transpiler = new Bun.Transpiler({ loader: loader as "ts" });
    transpilers.set(loader, transpiler);
  }
  return transpiler;
}

export function importsOf(file: string, text: string): string[] {
  try {
    return transpilerFor(file)
      .scanImports(text)
      .map((entry) => entry.path);
  } catch {
    return [];
  }
}

const PACKAGE_NAMES = [...WORKSPACE_DIRS.keys()]
  .map((name) => name.replace(/-/g, "\\-"))
  .join("|");
const ROOT_NAMES = WORKSPACE_ROOTS.join("|");
// `../../apps/server/`, `../../web/` or `../../../apps/browser-extension/`: a path
// relative to the file, so it can only mean this repository, from any file.
const RELATIVE_REACH = new RegExp(
  `["'\`/]\\.\\./(?:(?:${ROOT_NAMES})/)?(${PACKAGE_NAMES})(?=["'\`/])`,
  "g",
);
// The same reach spelled as path segments: join(dir, "..", "..", "..", "apps", "cli", "src")
// or join(dir, "..", "..", "apps", "playground").
const SEGMENT_REACH = new RegExp(
  `["'\`]\\.\\.["'\`]\\s*,\\s*(?:["'\`](?:${ROOT_NAMES})["'\`]\\s*,\\s*)?["'\`](${PACKAGE_NAMES})["'\`]`,
  "g",
);
// The same as segments from the repo root: join(ROOT, "apps", "cli", "src").
const ROOTED_SEGMENT_REACH = new RegExp(
  `["'\`](?:${ROOT_NAMES})["'\`]\\s*,\\s*["'\`](${PACKAGE_NAMES})["'\`]`,
  "g",
);
// `apps/web/`: from test code it means this repository; from product code
// it is usually a path in someone else's checkout (a worktree, a workspace),
// so it counts only in test files and test helpers.
const ROOTED_REACH = new RegExp(
  `["'\`/](?:${ROOT_NAMES})/(${PACKAGE_NAMES})(?=["'\`/])`,
  "g",
);
const DOCS_REACH = /["'`/]docs\//;
export const TEST_CODE =
  /(\.test\.[a-z]+$|\/(test-helpers|__tests__|__fixtures__|fixtures)\/)/;

/**
 * Files that read the disk and name another package or docs/ in a string that
 * is never a path they read. Each entry says what the string is. The literal
 * scan skips these files; their imports are still followed.
 */
export const LITERAL_FALSE_POSITIVES: Record<string, string> = {
  "apps/server/convex/signals.test.ts":
    "docs/line/principles.md is a principles value in a fixture",
  "apps/web/server/staticAssets.test.ts":
    "/docs/guide.js is a URL path passed to isBuildArtifactPath",
  "apps/cli/src/cloudAgents/codex.test.ts":
    "packages/web is a directory it makes inside a temporary git repo",
  "apps/web/lib/__tests__/tabLocation.test.ts":
    "/docs/test and docs/why?#.md are tab URLs it parses",
};

/** Code with comments removed, so a path named in prose is not counted. */
function withoutComments(file: string, text: string): string {
  try {
    return transpilerFor(file).transformSync(text);
  } catch {
    return text;
  }
}

/** The areas, and the directories behind them, a disk-reading file names outside its own package. */
export function literalReach(
  file: string,
  text: string,
  ownPackage: string,
): Array<[Area, string]> {
  if (!READS_DISK.test(text)) return [];
  const code = withoutComments(file, text);
  if (!READS_DISK.test(code)) return [];
  const hits: Array<[Area, string]> = [];
  const testCode = TEST_CODE.test(file);
  const matches = [
    ...code.matchAll(RELATIVE_REACH),
    ...code.matchAll(SEGMENT_REACH),
    ...(testCode
      ? [...code.matchAll(ROOTED_REACH), ...code.matchAll(ROOTED_SEGMENT_REACH)]
      : []),
  ];
  for (const match of matches) {
    if (match[1] === ownPackage) continue;
    const dir = WORKSPACE_DIRS.get(match[1])!;
    const area = areaOf(`${dir}/`);
    if (area) hits.push([area, dir]);
  }
  if (testCode && DOCS_REACH.test(code)) hits.push(["docs", "docs"]);
  return hits;
}

export type Reach = Map<Area | "unmapped", string[]>;

type Node = {
  area: Area | "unmapped" | null;
  deps: string[];
  reads: Array<[Area, string]>;
};

const nodes = new Map<string, Node>();

/** One file's area, the files it imports and what it reads off disk, read once per process. */
function nodeOf(file: string): Node {
  let node = nodes.get(file);
  if (node) return node;
  node = { area: null, deps: [], reads: [] };
  nodes.set(file, node);
  if (file === PLATFORM_MARKER) {
    node.area = "platform";
    return node;
  }
  const rel = relative(ROOT, file);
  if (rel.startsWith("..")) return node;
  node.area = areaOf(rel) ?? "unmapped";
  // The mirror's own imports are npm packages.
  if (
    node.area === "platform" ||
    !CODE_EXT.test(file) ||
    !existsSync(file) ||
    !statSync(file).isFile()
  )
    return node;
  const text = readFileSync(file, "utf8");
  const ownPackage = WORKSPACE_ROOTS.includes(rel.split("/")[0])
    ? rel.split("/")[1]
    : "";
  node.reads =
    rel in LITERAL_FALSE_POSITIVES ? [] : literalReach(file, text, ownPackage);
  for (const spec of importsOf(file, text)) {
    const target = resolveImport(spec, file);
    if (target) node.deps.push(target);
  }
  return node;
}

/** The areas one test file reaches, each with the chain of files that first reached it. */
export function reachOfFile(test: string): Reach {
  const reach: Reach = new Map();
  const parent = new Map<string, string | null>([[test, null]]);
  const chainTo = (file: string) => {
    const chain: string[] = [];
    for (let at: string | null = file; at; at = parent.get(at) ?? null) {
      chain.unshift(
        at === PLATFORM_MARKER ? "@platform/*" : relative(ROOT, at),
      );
    }
    return chain;
  };
  const queue = [test];
  for (let i = 0; i < queue.length; i++) {
    const file = queue[i];
    const node = nodeOf(file);
    if (node.area && !reach.has(node.area)) reach.set(node.area, chainTo(file));
    for (const [area, dir] of node.reads) {
      if (!reach.has(area))
        reach.set(area, [...chainTo(file), `(reads ${dir} from disk)`]);
    }
    for (const dep of node.deps) {
      if (!parent.has(dep)) {
        parent.set(dep, file);
        queue.push(dep);
      }
    }
  }
  return reach;
}

/** The test files a job runs. */
export function jobTestFiles(job: string): string[] {
  const excludes = (JOB_TEST_EXCLUDES[job] ?? []).map((dir) => join(ROOT, dir));
  return JOB_TEST_ROOTS[job]
    .flatMap((root) => {
      const path = join(ROOT, root);
      return TEST_FILE.test(root) ? [path] : testFiles(path);
    })
    .filter((file) => !excludes.some((dir) => file.startsWith(dir)));
}

/** A job's test files, without the tree-wide ones. */
export function jobTests(job: string): string[] {
  return jobTestFiles(job).filter((file) => !TREE_WIDE_TEST.test(file));
}

/** The areas a job's test files reach together, each with one example chain. */
export function reachOf(job: string): Reach {
  const reach: Reach = new Map();
  for (const test of jobTests(job)) {
    for (const [area, chain] of reachOfFile(test))
      if (!reach.has(area)) reach.set(area, chain);
  }
  return reach;
}

/**
 * A job's test files that reach an area the job does not gate on, with what
 * they reach. The job can be skipped for a change that breaks them, so the
 * always-run job runs them on every change. A file outside every area counts
 * as no crossing: any change to one runs every job.
 */
export function crossingTests(
  job: string,
): Array<{ file: string; areas: Array<[Area, string[]]> }> {
  const gate = new Set<string>(JOB_AREAS[job]);
  const out: Array<{ file: string; areas: Array<[Area, string[]]> }> = [];
  for (const test of jobTests(job)) {
    const areas = [...reachOfFile(test)].filter(
      ([area]) => area !== "unmapped" && !gate.has(area),
    ) as Array<[Area, string[]]>;
    if (areas.length > 0) out.push({ file: relative(ROOT, test), areas });
  }
  return out;
}

if (import.meta.main) {
  for (const job of Object.keys(JOB_TEST_ROOTS)) {
    const started = performance.now();
    const reach = reachOf(job);
    const crossing = crossingTests(job);
    console.log(
      `${job} (${Math.round(performance.now() - started)}ms): gates on ${JOB_AREAS[job].join(", ")}; ${crossing.length} test files reach further`,
    );
    for (const area of [...AREAS, "unmapped" as const]) {
      const chain = reach.get(area);
      if (chain) console.log(`  ${area}: ${chain.join(" -> ")}`);
    }
    for (const { file, areas } of crossing)
      console.log(
        `  always run ${file} (${areas.map(([area]) => area).join(", ")})`,
      );
  }
}
