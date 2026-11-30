import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";

type TsModule = typeof import("typescript");

export interface ConfiguredProject {
  name: string;
  tsconfig: string;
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

export function resolveDirectoryProjects<T extends ConfiguredProject>(
  root: string,
  bases: string[],
  configured: T[] | null,
): T[] | null {
  if (!configured?.length) return null;
  for (const abs of bases) {
    if (!fs.existsSync(abs)) continue;
    const relDir = path.relative(root, abs) || ".";
    const owners = configured.filter(
      (p) => path.dirname(path.normalize(p.tsconfig)) === relDir,
    );
    if (owners.length > 0) return owners;
    if (relDir === ".") {
      return configured.filter((p) =>
        fs.existsSync(path.join(root, p.tsconfig)),
      );
    }
  }
  return null;
}

export function tsconfigRootFiles(
  root: string,
  tsconfigRel: string,
): Set<string> | null {
  const abs = path.resolve(root, tsconfigRel);
  if (!fs.existsSync(abs)) return null;
  const ts = loadTypeScript(root);
  if (!ts) return null;
  const read = ts.readConfigFile(abs, ts.sys.readFile);
  if (read.error) return null;
  const parsed = ts.parseJsonConfigFileContent(
    read.config,
    ts.sys,
    path.dirname(abs),
    undefined,
    abs,
  );
  const files = new Set<string>();
  for (const file of parsed.fileNames) {
    const rel = path.relative(root, file).split(path.sep).join("/");
    if (!rel.startsWith("..")) files.add(rel);
  }
  return files;
}
