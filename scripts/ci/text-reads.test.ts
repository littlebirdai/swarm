import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PathEvaluator, pathReads, resolveLiterals } from "./text-reads";

const root = realpathSync(mkdtempSync(join(tmpdir(), "text-reads-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function write(rel: string, text = ""): string {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}

write("package.json", "{}");
write("src/a.ts", "export const a = 1;");
write("src/b.ts", "export const b = 1;");
write("lib/deep/x.ts", "export const x = 1;");
const helper = write(
  "tools/paths.ts",
  'import { join } from "node:path";\nexport const REPO = join(import.meta.dir, "..");\n',
);

function readsOf(rel: string, text: string) {
  const file = write(rel, text);
  const evaluator = new PathEvaluator(root, (spec) =>
    spec === "../tools/paths"
      ? { file: helper, text: readFileSync(helper, "utf8") }
      : null,
  );
  const reads = pathReads(evaluator, root, file, text);
  return resolveLiterals(evaluator.kindOf, root, reads, [
    root,
    dirname(file),
    ...reads.bases,
  ]);
}

const rel = (paths: string[]) =>
  paths.map((path) => path.slice(root.length + 1));

describe("pathReads", () => {
  test("resolves join, resolve, dirname and import.meta forms to the file a test reads", () => {
    const reads = readsOf(
      "checks/one.test.ts",
      [
        'import { readFileSync } from "node:fs";',
        'import path from "node:path";',
        'import { fileURLToPath } from "node:url";',
        "const HERE = path.dirname(fileURLToPath(import.meta.url));",
        'const SRC = path.resolve(HERE, "../src");',
        'readFileSync(path.join(SRC, "a.ts"), "utf8");',
        'readFileSync(new URL("../src/b.ts", import.meta.url), "utf8");',
      ].join("\n"),
    );
    expect(rel(reads.files)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(reads.dirs).toEqual([]);
  });

  test("follows template literals, string concatenation and imported constants", () => {
    const reads = readsOf(
      "checks/two.test.ts",
      [
        'import { REPO } from "../tools/paths";',
        'const ROOT = import.meta.dir + "/..";',
        "Bun.file(`${REPO}/src/a.ts`).text();",
        'readFileSync(ROOT + "/src/b.ts");',
      ].join("\n"),
    );
    expect(rel(reads.files)).toEqual(["src/a.ts", "src/b.ts"]);
  });

  test("a path bound to a name but never passed to a call is not a read", () => {
    const reads = readsOf(
      "checks/three.test.ts",
      'import { join } from "node:path";\nconst SRC = join(import.meta.dir, "..", "src");\n',
    );
    expect(reads).toEqual({ files: [], dirs: [] });
  });

  test("a directory walk reads every file under the directory", () => {
    const reads = readsOf(
      "checks/four.test.ts",
      'import { readdirSync } from "node:fs";\nimport { join } from "node:path";\nreaddirSync(join(import.meta.dir, "..", "lib"), { recursive: true });\n',
    );
    expect(rel(reads.dirs)).toEqual(["lib"]);
  });

  test("a read with an unknown file name scans the directory it starts from", () => {
    const reads = readsOf(
      "checks/five.test.ts",
      'import { join } from "node:path";\nconst LIB = join(import.meta.dir, "..", "lib");\nfor (const name of names()) readFileSync(join(LIB, name));\n',
    );
    expect(rel(reads.dirs)).toEqual(["lib"]);
  });

  test("a wrapper with an unknown argument resolves the literal paths it is called with", () => {
    const reads = readsOf(
      "checks/six.test.ts",
      [
        'import { join } from "node:path";',
        'const ROOT = join(import.meta.dir, "..");',
        'const read = (file: string) => readFileSync(join(ROOT, file), "utf8");',
        'expect(read("src/a.ts")).toContain("a");',
      ].join("\n"),
    );
    expect(rel(reads.files)).toEqual(["src/a.ts"]);
    expect(reads.dirs).toEqual([]);
  });

  test("a wrapper call keeps the path of a file that no longer exists", () => {
    const reads = readsOf(
      "checks/nine.test.ts",
      [
        'import { join } from "node:path";',
        'const ROOT = join(import.meta.dir, "..");',
        'const read = (file: string) => readFileSync(join(ROOT, file), "utf8");',
        'expect(read("src/deleted.ts")).toContain("a");',
      ].join("\n"),
    );
    expect(rel(reads.files)).toEqual(["src/deleted.ts"]);
    expect(rel(reads.dirs)).toEqual([""]);
  });

  test("a local function named resolve is not a path builder", () => {
    const reads = readsOf(
      "checks/eight.test.ts",
      'new Promise((resolve) => setTimeout(() => resolve(), 1));\nreadFileSync(resolve("x"));\n',
    );
    expect(reads).toEqual({ files: [], dirs: [] });
  });

  test("ignores paths in comments and paths outside the root", () => {
    const reads = readsOf(
      "checks/seven.test.ts",
      '// readFileSync(join(import.meta.dir, "..", "src", "a.ts"))\nreadFileSync("/etc/hosts");\n',
    );
    expect(reads).toEqual({ files: [], dirs: [] });
  });
});
