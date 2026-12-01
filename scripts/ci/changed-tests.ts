import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  CODE_EXT,
  importedPath,
  importsOf,
  PLATFORM_MARKER,
  READS_DISK,
  resolveImport,
  TEST_CODE,
} from "./test-reach";
import {
  type FileReads,
  PathEvaluator,
  pathReads,
  resolveLiterals,
  type TextReads,
} from "./text-reads";

export const ROOT = join(import.meta.dir, "..", "..");
export const RUNNABLE_TEST = /\.test\.(ts|tsx|js|jsx|mjs|cjs)$/;
const TEST_KIT = /\.(testkit|testutil|test-utils?)\.[cm]?[jt]sx?$/;
const HELPER_PACKAGE = `${sep}packages${sep}test-helpers${sep}`;

export type Reason =
  | { kind: "changed"; file: string }
  | { kind: "imports"; file: string; chain: string[] }
  | { kind: "reads"; file: string; via: string }
  | { kind: "scans"; file: string; dir: string; via: string };

export type Selection = { test: string; reasons: Reason[] };

export type SelectOptions = { textReads?: boolean };

function git(args: string[], cwd: string): string | null {
  const result = Bun.spawnSync(["git", ...args], { cwd, stderr: "pipe" });
  return result.exitCode === 0 ? result.stdout.toString() : null;
}

function paths(output: string | null): string[] {
  return (output ?? "").split("\0").filter(Boolean);
}

export function listTestFiles(root = ROOT): string[] {
  return paths(
    git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], root),
  )
    .filter(
      (file) =>
        RUNNABLE_TEST.test(file) &&
        !file.startsWith("platform/") &&
        !file.split("/").includes("node_modules"),
    )
    .map((file) => join(root, file))
    .filter((file) => existsSync(file));
}

export function changedFiles(base: string | null, root = ROOT): string[] {
  const ref = base ?? "origin/main";
  const mergeBase = git(["merge-base", ref, "HEAD"], root)?.trim() || null;
  if (base && !mergeBase) throw new Error(`No merge base with ${base}`);
  const diff = git(
    ["diff", "-z", "--name-only", "--no-renames", mergeBase ?? "HEAD"],
    root,
  );
  const untracked = git(
    ["ls-files", "-z", "--others", "--exclude-standard"],
    root,
  );
  return [...new Set([...paths(diff), ...paths(untracked)])].sort();
}

const MISSING = "missing:";

function missingKey(path: string): string {
  return MISSING + path.replace(/\.([cm]?[jt]sx?)$/, "");
}

type Node = { deps: string[]; text: string | null; readsDisk: boolean };

export class TestGraph {
  private nodes = new Map<string, Node>();
  private reverse: Map<string, string[]> | null = null;
  private readsCache = new Map<string, TextReads>();
  private moduleReads = new Map<string, FileReads | null>();
  private evaluator: PathEvaluator;
  private resolved = new Map<string, string | null>();

  constructor(
    readonly tests: string[],
    readonly root = ROOT,
  ) {
    this.evaluator = new PathEvaluator(root, (spec, from) => {
      const file = this.resolve(spec, from);
      const text = file ? this.node(file).text : null;
      return file && text !== null ? { file, text } : null;
    });
  }

  private resolve(spec: string, from: string): string | null {
    const key = `${dirname(from)}\0${spec}`;
    let target = this.resolved.get(key);
    if (target === undefined) {
      target = resolveImport(spec, from);
      this.resolved.set(key, target);
    }
    return target;
  }

  node(file: string): Node {
    let node = this.nodes.get(file);
    if (node) return node;
    node = { deps: [], text: null, readsDisk: false };
    this.nodes.set(file, node);
    if (
      file === PLATFORM_MARKER ||
      !CODE_EXT.test(file) ||
      file.includes(`${sep}node_modules${sep}`) ||
      !existsSync(file) ||
      !statSync(file).isFile()
    )
      return node;
    node.text = readFileSync(file, "utf8");
    node.readsDisk = READS_DISK.test(node.text);
    for (const spec of importsOf(file, node.text)) {
      const target = this.resolve(spec, file);
      if (target && !target.endsWith(`${sep}package.json`)) {
        node.deps.push(target);
        continue;
      }
      const path = importedPath(spec, file);
      if (path && (!existsSync(path) || statSync(path).isDirectory()))
        node.deps.push(missingKey(path));
      else if (target) node.deps.push(target);
    }
    return node;
  }

  private reverseEdges(): Map<string, string[]> {
    if (this.reverse) return this.reverse;
    const reverse = new Map<string, string[]>();
    const seen = new Set<string>(this.tests);
    const queue = [...this.tests];
    for (let at = 0; at < queue.length; at++) {
      for (const dep of this.node(queue[at]).deps) {
        const importers = reverse.get(dep);
        if (importers) importers.push(queue[at]);
        else reverse.set(dep, [queue[at]]);
        if (!seen.has(dep)) {
          seen.add(dep);
          queue.push(dep);
        }
      }
    }
    this.reverse = reverse;
    return reverse;
  }

  private importers(changed: string[]): Map<string, string[]> {
    const reverse = this.reverseEdges();
    const chains = new Map<string, string[]>();
    const queue: string[] = [];
    for (const file of changed) {
      const keys = [
        file.startsWith(`${PLATFORM_MARKER}${sep}`) ? PLATFORM_MARKER : file,
      ];
      if (!existsSync(file)) {
        keys.push(missingKey(file));
        if (/^index\./.test(basename(file)))
          keys.push(missingKey(dirname(file)));
      }
      for (const key of keys) {
        if (chains.has(key)) continue;
        chains.set(key, [file]);
        queue.push(key);
      }
    }
    for (let at = 0; at < queue.length; at++) {
      const chain = chains.get(queue[at])!;
      for (const importer of reverse.get(queue[at]) ?? []) {
        if (chains.has(importer)) continue;
        chains.set(importer, [importer, ...chain]);
        queue.push(importer);
      }
    }
    return chains;
  }

  private readsOfModule(file: string): FileReads | null {
    if (this.moduleReads.has(file)) return this.moduleReads.get(file)!;
    const text = this.node(file).text;
    const reads =
      text === null ? null : pathReads(this.evaluator, this.root, file, text);
    this.moduleReads.set(file, reads);
    return reads;
  }

  private helpersOf(test: string): string[] {
    const helpers: string[] = [];
    const seen = new Set([test]);
    const queue = [test];
    for (let at = 0; at < queue.length; at++) {
      for (const dep of this.node(queue[at]).deps) {
        if (seen.has(dep)) continue;
        seen.add(dep);
        const helper =
          TEST_CODE.test(dep) ||
          TEST_KIT.test(dep) ||
          dep.includes(HELPER_PACKAGE);
        if (!helper && !this.node(dep).readsDisk) continue;
        helpers.push(dep);
        if (!helper) continue;
        queue.push(dep);
      }
    }
    return helpers;
  }

  textReadsOf(test: string): TextReads {
    const cached = this.readsCache.get(test);
    if (cached) return cached;
    const modules = [test, ...this.helpersOf(test)];
    const readsDisk = modules.some((file) => this.node(file).readsDisk);
    let result: TextReads = { files: [], dirs: [] };
    if (readsDisk) {
      const merged = {
        files: new Set<string>(),
        dirs: new Set<string>(),
        partials: new Set<string>(),
        bases: new Set<string>(),
        literals: new Set<string>(),
      };
      const bases = [this.root];
      for (const file of modules) {
        const reads = this.readsOfModule(file);
        if (!reads) continue;
        for (const path of reads.files) merged.files.add(path);
        for (const path of reads.dirs) merged.dirs.add(path);
        for (const path of reads.partials) merged.partials.add(path);
        for (const literal of reads.literals) merged.literals.add(literal);
        bases.push(dirname(file), ...reads.bases);
        for (const base of reads.bases) merged.bases.add(base);
      }
      result = resolveLiterals(this.evaluator.kindOf, this.root, merged, bases);
    }
    this.readsCache.set(test, result);
    return result;
  }

  select(changedPaths: string[], options: SelectOptions = {}): Selection[] {
    const textReads = options.textReads ?? true;
    const changed = [
      ...new Set(changedPaths.map((path) => resolve(this.root, path))),
    ];
    const rel = (file: string) => relative(this.root, file);
    const byTest = new Map<string, Reason[]>();
    const add = (test: string, reason: Reason) => {
      const reasons = byTest.get(test);
      if (reasons) reasons.push(reason);
      else byTest.set(test, [reason]);
    };
    const testSet = new Set(this.tests);
    for (const file of changed)
      if (testSet.has(file)) add(file, { kind: "changed", file: rel(file) });
    const chains = this.importers(changed);
    for (const test of this.tests) {
      const chain = chains.get(test);
      if (chain && chain.length > 1)
        add(test, {
          kind: "imports",
          file: rel(chain.at(-1)!),
          chain: chain.map(rel),
        });
    }
    if (textReads) {
      for (const test of this.tests) {
        const reads = this.textReadsOf(test);
        if (reads.files.length === 0 && reads.dirs.length === 0) continue;
        const files = new Set(reads.files);
        for (const file of changed) {
          if (file === test) continue;
          if (files.has(file)) {
            add(test, { kind: "reads", file: rel(file), via: rel(test) });
            continue;
          }
          const dir = reads.dirs.find((path) =>
            file.startsWith(`${path}${sep}`),
          );
          if (dir)
            add(test, {
              kind: "scans",
              file: rel(file),
              dir: rel(dir) || ".",
              via: rel(test),
            });
        }
      }
    }
    return [...byTest]
      .map(([test, reasons]) => ({ test: rel(test), reasons }))
      .sort((a, b) => a.test.localeCompare(b.test));
  }
}

export function describeReason(reason: Reason): string {
  switch (reason.kind) {
    case "changed":
      return "the test file changed";
    case "imports":
      return `imports ${reason.file} (${reason.chain.join(" -> ")})`;
    case "reads":
      return `reads ${reason.file} as text`;
    case "scans":
      return `scans ${reason.dir}/, which holds ${reason.file}`;
  }
}
