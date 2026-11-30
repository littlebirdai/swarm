import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const CHECK_CONFIG_PATH = join(REPO_ROOT, ".codecast/check.toml");

const APP_SOURCE_ROOTS = [
  "apps/cli/src",
  "apps/web/app",
  "apps/web/components",
  "apps/web/hooks",
  "apps/web/lib",
  "apps/web/src",
  "apps/web/store",
  "apps/web/shortcuts",
  "apps/web/tips",
  "apps/web/server",
  "apps/server/convex",
  "apps/mobile",
  "apps/relay/src",
  "apps/evals/src",
  "apps/playground/src",
  "apps/playground/convex",
  "apps/playground/runtime",
  "apps/playground/worker",
];

function readConfiguredProjects(): Record<string, string> {
  const parsed = Bun.TOML.parse(readFileSync(CHECK_CONFIG_PATH, "utf8")) as {
    projects: Record<string, string>;
  };
  return parsed.projects;
}

function parseProgramFiles(tsconfigRelPath: string): {
  errors: string[];
  files: string[];
} {
  const configPath = resolve(REPO_ROOT, tsconfigRelPath);
  const readResult = ts.readConfigFile(configPath, ts.sys.readFile);
  if (readResult.error) {
    return {
      errors: [
        ts.flattenDiagnosticMessageText(readResult.error.messageText, "\n"),
      ],
      files: [],
    };
  }
  const parsed = ts.parseJsonConfigFileContent(
    readResult.config,
    ts.sys,
    dirname(configPath),
    undefined,
    configPath,
  );
  const errors = parsed.errors.map((diagnostic) =>
    ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
  );
  const files = parsed.fileNames.map((file) => relative(REPO_ROOT, file));
  return { errors, files };
}

function collectSourceFiles(): string[] {
  const files: string[] = [];

  for (const dir of APP_SOURCE_ROOTS) {
    const absDir = join(REPO_ROOT, dir);
    for (const rel of new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: absDir })) {
      const full = `${dir}/${rel}`;
      if (
        full.includes("/node_modules/") ||
        full.includes("/dist/") ||
        full.includes("/_generated/") ||
        full.includes("/.expo/")
      ) {
        continue;
      }
      if (full.endsWith(".d.ts")) continue;
      if (!full.startsWith("apps/cli/src/")) {
        if (/\.test\.tsx?$/.test(full) || full.includes("/__tests__/")) {
          continue;
        }
      }
      if (full.startsWith("apps/web/") && /\.native\.tsx?$/.test(full)) {
        continue;
      }
      if (
        full.startsWith("apps/mobile/") &&
        (full.startsWith("apps/mobile/scripts/") ||
          full.startsWith("apps/mobile/store-shots/"))
      ) {
        continue;
      }
      files.push(full);
    }
  }

  for (const rel of new Bun.Glob("*/src/**/*.{ts,tsx}").scanSync({
    cwd: join(REPO_ROOT, "packages"),
  })) {
    const full = `packages/${rel}`;
    if (
      full.includes("/node_modules/") ||
      full.includes("/dist/") ||
      full.endsWith(".d.ts") ||
      /\.test\.tsx?$/.test(full) ||
      full.includes("/__tests__/")
    ) {
      continue;
    }
    files.push(full);
  }

  return [...files].sort();
}

describe("typecheck program coverage", () => {
  test("every configured program parses cleanly and includes files", () => {
    const projects = readConfiguredProjects();
    for (const [name, relCfg] of Object.entries(projects)) {
      const absCfg = resolve(REPO_ROOT, relCfg);
      expect(existsSync(absCfg), `${name}: ${relCfg} exists`).toBe(true);
      const { errors, files } = parseProgramFiles(relCfg);
      expect(errors, `${name}: config errors`).toEqual([]);
      expect(files.length, `${name}: non-empty file list`).toBeGreaterThan(0);
    }
  });

  test("every source file is covered by at least one configured program", () => {
    const projects = readConfiguredProjects();
    const covered = new Set<string>();
    for (const relCfg of Object.values(projects)) {
      const { files } = parseProgramFiles(relCfg);
      for (const file of files) covered.add(file);
    }

    const uncovered = collectSourceFiles().filter((file) => !covered.has(file));
    expect(uncovered).toEqual([]);
  });
});
