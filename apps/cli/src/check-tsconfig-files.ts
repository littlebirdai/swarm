import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";

type TsModule = typeof import("typescript");

export interface ConfiguredProject {
  name: string;
  tsconfig: string;
}

export interface TsconfigCoverage {
  files: Set<string>;
  includeDirs: Set<string>;
}

let cachedTs: TsModule | null | undefined;

function loadTypeScript(root: string): TsModule | null {
  if (cachedTs !== undefined) return cachedTs;
  for (const base of [path.join(root, "package.json"), import.meta.url]) {
    try {
      const req = createRequire(base);
      cachedTs = req("typescript") as TsModule;
      return cachedTs;
    } catch {}
  }
  cachedTs = null;
  return null;
}

export function isDotRelativePath(name: string): boolean {
  return name === "." || name === ".." || /^\.\.?[\\/]/.test(name);
}

export function dedupeProjects<T extends ConfiguredProject>(items: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    if (seen.has(item.name)) continue;
    seen.add(item.name);
    out.push(item);
  }
  return out;
}

export function resolveCandidateBases(
  root: string,
  cwd: string,
  name: string,
): string[] {
  const fromCwd = path.resolve(cwd, name);
  return isDotRelativePath(name)
    ? [fromCwd]
    : [fromCwd, path.resolve(root, name)];
}

export function resolveDirectoryProjects<T extends ConfiguredProject>(
  root: string,
  cwd: string,
  name: string,
  configured: T[] | null,
): T[] | null {
  if (!configured?.length) return null;
  const fromCwd = path.resolve(cwd, name);
  const bases = isDotRelativePath(name)
    ? [fromCwd]
    : [fromCwd, path.resolve(root, name)];
  for (const abs of bases) {
    if (!fs.existsSync(abs)) continue;
    const relDir = path.relative(root, abs) || ".";
    const owners = configured.filter(
      (p) => path.dirname(path.normalize(p.tsconfig)) === relDir,
    );
    if (owners.length > 0) return owners;
    if (relDir === "." && abs === fromCwd) {
      return configured.filter((p) =>
        fs.existsSync(path.join(root, p.tsconfig)),
      );
    }
  }
  return null;
}

function includePatternBaseDir(
  root: string,
  configDir: string,
  pattern: string,
): string | null {
  const wildcard = pattern.search(/[*?]/);
  const prefix = wildcard === -1 ? pattern : pattern.slice(0, wildcard);
  const abs = path.resolve(configDir, prefix || ".");
  const target =
    wildcard === -1 && fs.existsSync(abs) && fs.statSync(abs).isFile()
      ? path.dirname(abs)
      : abs;
  const rel = path.relative(root, target).split(path.sep).join("/");
  if (rel.startsWith("..")) return null;
  return rel || ".";
}

export function tsconfigCoverage(
  root: string,
  tsconfigRel: string,
): TsconfigCoverage | null {
  const abs = path.resolve(root, tsconfigRel);
  if (!fs.existsSync(abs)) return null;
  const ts = loadTypeScript(root);
  if (!ts) return null;
  const read = ts.readConfigFile(abs, ts.sys.readFile);
  if (read.error) return null;
  const configDir = path.dirname(abs);
  const parsed = ts.parseJsonConfigFileContent(
    read.config,
    ts.sys,
    configDir,
    undefined,
    abs,
  );
  const files = new Set<string>();
  for (const file of parsed.fileNames) {
    const rel = path.relative(root, file).split(path.sep).join("/");
    if (!rel.startsWith("..")) files.add(rel);
  }
  const includeDirs = new Set<string>();
  const rawInclude = (parsed.raw as { include?: unknown } | undefined)?.include;
  if (Array.isArray(rawInclude)) {
    for (const pattern of rawInclude) {
      if (typeof pattern !== "string") continue;
      const baseDir = includePatternBaseDir(root, configDir, pattern);
      if (baseDir) includeDirs.add(baseDir);
    }
  }
  return { files, includeDirs };
}

export function isUnderAnyDir(relPath: string, dirs: Set<string>): boolean {
  for (const dir of dirs) {
    if (dir === "." || relPath === dir || relPath.startsWith(`${dir}/`)) {
      return true;
    }
  }
  return false;
}

export function matchesTsconfigCoverage(
  root: string,
  relPath: string,
  coverage: TsconfigCoverage | null,
  hasBuildInfo: boolean,
): boolean | null {
  if (!coverage || !fs.existsSync(path.join(root, relPath))) return null;
  if (coverage.files.has(relPath)) return true;
  if (
    !hasBuildInfo &&
    !/\.test\.[cm]?[jt]sx?$/.test(relPath) &&
    isUnderAnyDir(relPath, coverage.includeDirs)
  ) {
    return true;
  }
  return false;
}
