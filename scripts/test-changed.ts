#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { SUITES } from "./ci/always-run-tests";
import {
  changedFiles,
  describeReason,
  listTestFiles,
  ROOT,
  type Selection,
  TestGraph,
} from "./ci/changed-tests";

export type Options = {
  base: string | null;
  files: string[] | null;
  dryRun: boolean;
  json: boolean;
};

export function parseArgs(argv: string[]): Options {
  const options: Options = {
    base: null,
    files: null,
    dryRun: false,
    json: false,
  };
  for (let at = 0; at < argv.length; at++) {
    const arg = argv[at];
    if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--base") {
      const ref = argv[++at];
      if (!ref || ref.startsWith("--")) throw new Error("--base needs a ref");
      options.base = ref;
    } else if (arg === "--files") {
      options.files = [];
      while (at + 1 < argv.length && !argv[at + 1].startsWith("--"))
        options.files.push(argv[++at]);
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  if (options.base && options.files)
    throw new Error("Use --base or --files, not both");
  return options;
}

export type RunGroup = { dir: string; flags: string[]; files: string[] };

function runDir(test: string): string {
  for (let dir = dirname(join(ROOT, test)); dir !== ROOT; dir = dirname(dir)) {
    const rel = relative(ROOT, dir);
    if (rel.split("/").length === 2 && existsSync(join(dir, "package.json")))
      return rel;
  }
  return ".";
}

const SEPARATE_GROUPS: Array<{ dir: string; prefix: string; flags: string[] }> =
  [
    {
      dir: "apps/cli",
      prefix: "apps/cli/src/computer/",
      flags: ["--isolate", "--path-ignore-patterns="],
    },
  ];

const GROUP_FLAGS: Record<string, string[]> = {
  "apps/cli": ["--parallel", "--timeout=20000"],
};

function groupOf(test: string): { key: string; dir: string; flags: string[] } {
  const separate = SEPARATE_GROUPS.find(({ prefix }) =>
    test.startsWith(prefix),
  );
  if (separate)
    return { key: separate.prefix, dir: separate.dir, flags: separate.flags };
  const dir = runDir(test);
  const flags =
    GROUP_FLAGS[dir] ?? SUITES.find((suite) => suite.dir === dir)?.flags ?? [];
  return { key: dir, dir, flags };
}

export function runGroups(selections: Selection[]): RunGroup[] {
  const groups = new Map<string, RunGroup>();
  for (const { test } of selections) {
    const { key, dir, flags } = groupOf(test);
    let group = groups.get(key);
    if (!group) {
      group = { dir, flags, files: [] };
      groups.set(key, group);
    }
    group.files.push(`./${relative(join(ROOT, dir), join(ROOT, test))}`);
  }
  return [...groups.values()].sort(
    (a, b) =>
      a.dir.localeCompare(b.dir) || a.files[0].localeCompare(b.files[0]),
  );
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  const started = performance.now();
  const changed = options.files ?? changedFiles(options.base);
  const tests = listTestFiles();
  const selections = new TestGraph(tests).select(changed);
  const millis = Math.round(performance.now() - started);
  const groups = runGroups(selections);
  if (options.json) {
    console.log(
      JSON.stringify(
        { changed, total: tests.length, millis, selections, groups },
        null,
        2,
      ),
    );
    return 0;
  }
  console.log(
    `${changed.length} changed files; ${selections.length} of ${tests.length} test files selected in ${millis}ms`,
  );
  if (selections.length === 0) {
    console.log("No test file reads or imports the changed files.");
    return 0;
  }
  for (const { test, reasons } of selections)
    console.log(`  ${test}: ${reasons.map(describeReason).join("; ")}`);
  if (options.dryRun) return 0;
  let failed = 0;
  for (const group of groups) {
    console.log(`\n${group.dir}: bun test (${group.files.length} files)`);
    const proc = Bun.spawn(["bun", "test", ...group.flags, ...group.files], {
      cwd: join(ROOT, group.dir),
      stdio: ["inherit", "inherit", "inherit"],
    });
    if ((await proc.exited) !== 0) failed++;
  }
  return failed === 0 ? 0 : 1;
}

if (import.meta.main) process.exitCode = await main();
