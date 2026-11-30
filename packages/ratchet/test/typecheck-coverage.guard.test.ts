import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import {
  LOCAL_ONLY_PROGRAMS,
  typecheckPrograms,
} from "../../../scripts/ci/typecheck";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const CHECK_CONFIG_PATH = join(REPO_ROOT, ".codecast/check.toml");

const IGNORED_SEGMENTS = new Set([
  "node_modules",
  "dist",
  "_generated",
  ".expo",
  ".next",
  ".turbo",
]);

const IGNORED_WEB_TOP_DIRS = new Set([
  "docs-shots",
  "e2e",
  "node_modules",
  "perf",
  "plugins",
  "preview",
  "public",
  "scripts",
  "tours",
]);

const IGNORED_MOBILE_TOP_DIRS = new Set([
  ".expo",
  "node_modules",
  "scripts",
  "store-shots",
]);

function readAllConfiguredProjects(): Record<string, string> {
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

function hasIgnoredSegment(relPath: string): boolean {
  return relPath.split("/").some((segment) => IGNORED_SEGMENTS.has(segment));
}

function isTestPath(relPath: string): boolean {
  return /\.test\.tsx?$/.test(relPath) || relPath.includes("/__tests__/");
}

function scanTsFiles(
  baseRel: string,
  pattern: string,
  predicate: (relPath: string) => boolean,
): string[] {
  const absBase = join(REPO_ROOT, baseRel);
  if (!existsSync(absBase)) return [];
  const out: string[] = [];
  for (const rel of new Bun.Glob(pattern).scanSync({ cwd: absBase })) {
    const full = `${baseRel}/${rel}`;
    if (hasIgnoredSegment(full) || full.endsWith(".d.ts")) continue;
    if (predicate(full)) out.push(full);
  }
  return out;
}

function collectCiRequiredFiles(): string[] {
  const files = new Set<string>();

  for (const file of scanTsFiles("apps/cli/src", "**/*.{ts,tsx}", () => true)) {
    files.add(file);
  }
  for (const file of scanTsFiles(
    "tests/codex-driver-parity",
    "*.ts",
    () => true,
  )) {
    files.add(file);
  }

  for (const entry of readdirSync(join(REPO_ROOT, "apps/web"), {
    withFileTypes: true,
  })) {
    if (!entry.isDirectory() || IGNORED_WEB_TOP_DIRS.has(entry.name)) continue;
    for (const file of scanTsFiles(
      `apps/web/${entry.name}`,
      "**/*.{ts,tsx}",
      (full) => {
        if (/\.native\.tsx?$/.test(full)) return false;
        if (!isTestPath(full)) return true;
        if (full.startsWith("apps/web/test-helpers/")) return true;
        if (
          /test-helpers\/mountWeb["']/.test(
            readFileSync(join(REPO_ROOT, full), "utf8"),
          )
        ) {
          return true;
        }
        return false;
      },
    )) {
      files.add(file);
    }
  }

  for (const file of scanTsFiles(
    "apps/web/store/__tests__/sim",
    "**/*.ts",
    () => true,
  )) {
    files.add(file);
  }
  for (const simRoot of [
    "apps/web/store/__tests__/inboxSimHarness.ts",
    "apps/web/store/__tests__/inboxConvergenceSim.test.ts",
    "apps/web/store/__tests__/inboxMultiWindowSim.test.ts",
    "apps/web/scripts/sim.ts",
  ]) {
    if (existsSync(join(REPO_ROOT, simRoot))) files.add(simRoot);
  }
  for (const file of scanTsFiles(
    "apps/web/scripts",
    "sync-probe*.ts",
    () => true,
  )) {
    files.add(file);
  }

  for (const file of scanTsFiles(
    "apps/server/convex",
    "**/*.{ts,tsx}",
    (full) => !isTestPath(full),
  )) {
    files.add(file);
  }
  for (const file of scanTsFiles(
    "apps/server/test-helpers",
    "**/*.{ts,tsx}",
    () => true,
  )) {
    files.add(file);
  }

  for (const file of scanTsFiles(
    "apps/relay",
    "{src,test}/**/*.{ts,tsx}",
    () => true,
  )) {
    files.add(file);
  }
  for (const file of scanTsFiles(
    "apps/evals",
    "{src,fixtures}/**/*.{ts,tsx}",
    () => true,
  )) {
    files.add(file);
  }
  for (const file of scanTsFiles(
    "apps/playground",
    "{src,convex,runtime,scripts,worker}/**/*.{ts,tsx}",
    () => true,
  )) {
    files.add(file);
  }
  if (existsSync(join(REPO_ROOT, "apps/playground/vite.config.ts"))) {
    files.add("apps/playground/vite.config.ts");
  }

  for (const file of scanTsFiles(
    "packages",
    "*/{src,test}/**/*.{ts,tsx}",
    () => true,
  )) {
    files.add(file);
  }

  return [...files].sort();
}

function collectMobileRequiredFiles(): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(join(REPO_ROOT, "apps/mobile"), {
    withFileTypes: true,
  })) {
    if (entry.isDirectory()) {
      if (IGNORED_MOBILE_TOP_DIRS.has(entry.name)) continue;
      files.push(
        ...scanTsFiles(
          `apps/mobile/${entry.name}`,
          "**/*.{ts,tsx}",
          (full) => !isTestPath(full),
        ),
      );
    } else if (
      entry.isFile() &&
      /\.tsx?$/.test(entry.name) &&
      !entry.name.endsWith(".d.ts") &&
      !/\.test\.tsx?$/.test(entry.name)
    ) {
      files.push(`apps/mobile/${entry.name}`);
    }
  }
  return files.sort();
}

describe("typecheck program coverage", () => {
  test("every configured program parses cleanly and includes files", () => {
    const projects = readAllConfiguredProjects();
    for (const [name, relCfg] of Object.entries(projects)) {
      const absCfg = resolve(REPO_ROOT, relCfg);
      expect(existsSync(absCfg), `${name}: ${relCfg} exists`).toBe(true);
      const { errors, files } = parseProgramFiles(relCfg);
      expect(errors, `${name}: config errors`).toEqual([]);
      expect(files.length, `${name}: non-empty file list`).toBeGreaterThan(0);
    }
  });

  test("every non-mobile source and covered test file belongs to a CI typecheck program", async () => {
    const ciPrograms = await typecheckPrograms();
    for (const localOnly of LOCAL_ONLY_PROGRAMS) {
      expect(Object.hasOwn(ciPrograms, localOnly)).toBe(false);
    }
    const covered = new Set<string>();
    for (const relCfg of Object.values(ciPrograms)) {
      const { files } = parseProgramFiles(relCfg);
      for (const file of files) covered.add(file);
    }

    const uncovered = collectCiRequiredFiles().filter(
      (file) => !covered.has(file),
    );
    expect(uncovered).toEqual([]);
  });

  test("every mobile source file belongs to the mobile program", () => {
    const projects = readAllConfiguredProjects();
    const { files } = parseProgramFiles(projects.mobile);
    const covered = new Set(files);
    const uncovered = collectMobileRequiredFiles().filter(
      (file) => !covered.has(file),
    );
    expect(uncovered).toEqual([]);
  });
});
