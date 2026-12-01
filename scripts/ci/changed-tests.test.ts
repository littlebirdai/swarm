import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs, runGroups } from "../test-changed";
import { ROOT, TestGraph } from "./changed-tests";

const root = realpathSync(mkdtempSync(join(tmpdir(), "changed-tests-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function write(rel: string, text = ""): string {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}

write("package.json", "{}");
write("src/a.ts", "export const a = 1;\n");
write("src/b.ts", 'import { a } from "./a";\nexport const b = a + 1;\n');
write("lib/deep/x.ts", "export const x = 1;\n");
const willDelete = write("src/will-delete.ts", "export const gone = 1;\n");
write(
  "src/test-helpers/source.ts",
  [
    'import { readFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'const ROOT = join(import.meta.dir, "..", "..");',
    'export const readSource = (rel: string) => readFileSync(join(ROOT, rel), "utf8");',
  ].join("\n"),
);
const tests = [
  write(
    "src/b.test.ts",
    'import { b } from "./b";\ntest("b", () => expect(b).toBe(2));\n',
  ),
  write(
    "src/a.guard.test.ts",
    [
      'import { readFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'const text = readFileSync(join(import.meta.dir, "a.ts"), "utf8");',
    ].join("\n"),
  ),
  write(
    "src/walk.guard.test.ts",
    [
      'import { readdirSync } from "node:fs";',
      'import { join } from "node:path";',
      'const files = readdirSync(join(import.meta.dir, "..", "lib"), { recursive: true });',
    ].join("\n"),
  ),
  write(
    "src/helper.guard.test.ts",
    'import { readSource } from "./test-helpers/source";\nexpect(readSource("src/a.ts")).toContain("a");\n',
  ),
  write("src/other.test.ts", 'test("other", () => {});\n'),
  write(
    "src/deleted-read.guard.test.ts",
    [
      'import { readFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'const text = readFileSync(join(import.meta.dir, "will-delete.ts"), "utf8");',
    ].join("\n"),
  ),
  write(
    "src/deleted-import.test.ts",
    'import { gone } from "./will-delete";\ntest("gone", () => expect(gone).toBe(1));\n',
  ),
];
const graph = new TestGraph(tests, root);

const selected = (changed: string[], textReads = true) =>
  graph.select(changed, { textReads }).map(({ test }) => test);

describe("TestGraph.select", () => {
  test("follows imports through every intermediate module", () => {
    expect(selected(["src/a.ts"], false)).toEqual(["src/b.test.ts"]);
    const [selection] = graph.select(["src/a.ts"], { textReads: false });
    expect(selection.reasons).toEqual([
      {
        kind: "imports",
        file: "src/a.ts",
        chain: ["src/b.test.ts", "src/b.ts", "src/a.ts"],
      },
    ]);
  });

  test("selects tests that read a changed file as text with no import of it", () => {
    expect(selected(["src/a.ts"])).toEqual([
      "src/a.guard.test.ts",
      "src/b.test.ts",
      "src/helper.guard.test.ts",
    ]);
    const reasons = graph
      .select(["src/a.ts"])
      .find(({ test }) => test === "src/a.guard.test.ts")?.reasons;
    expect(reasons).toEqual([
      { kind: "reads", file: "src/a.ts", via: "src/a.guard.test.ts" },
    ]);
  });

  test("selects tests that walk a directory holding a changed file", () => {
    expect(selected(["lib/deep/x.ts"])).toEqual(["src/walk.guard.test.ts"]);
    expect(selected(["lib/deep/new-file.md"])).toEqual([
      "src/walk.guard.test.ts",
    ]);
  });

  test("selects a changed test file and nothing for a file no test reaches", () => {
    expect(selected(["src/other.test.ts"])).toEqual(["src/other.test.ts"]);
    expect(selected(["docs/unrelated.md"])).toEqual([]);
  });
});

describe("a deleted source file", () => {
  test("selects the tests that read it as text and the tests that import it", () => {
    unlinkSync(willDelete);
    const fresh = new TestGraph(tests, root);
    expect(
      fresh
        .select(["src/will-delete.ts"])
        .map(({ test, reasons }) => [test, reasons.map(({ kind }) => kind)]),
    ).toEqual([
      ["src/deleted-import.test.ts", ["imports"]],
      ["src/deleted-read.guard.test.ts", ["reads"]],
    ]);
  });
});

describe("the Swarm repository", () => {
  const guard = join(ROOT, "apps/cli/src/daemon.bootOrder.guard.test.ts");
  const real = new TestGraph([guard]);

  test("a guard that reads daemon.ts as text is found only by the text-read edge", () => {
    expect(
      real.select(["apps/cli/src/daemon.ts"], { textReads: false }),
    ).toEqual([]);
    expect(real.select(["apps/cli/src/daemon.ts"])).toEqual([
      {
        test: "apps/cli/src/daemon.bootOrder.guard.test.ts",
        reasons: [
          {
            kind: "reads",
            file: "apps/cli/src/daemon.ts",
            via: "apps/cli/src/daemon.bootOrder.guard.test.ts",
          },
        ],
      },
    ]);
  });
});

describe("test-changed command line", () => {
  test("parses the base, the file list and the output modes", () => {
    expect(parseArgs(["--base", "main", "--dry-run"])).toEqual({
      base: "main",
      files: null,
      dryRun: true,
      json: false,
    });
    expect(parseArgs(["--files", "a.ts", "b.ts", "--json"])).toEqual({
      base: null,
      files: ["a.ts", "b.ts"],
      dryRun: false,
      json: true,
    });
    expect(() => parseArgs(["--base"])).toThrow("--base needs a ref");
    expect(() => parseArgs(["--base", "main", "--files", "a.ts"])).toThrow();
  });

  test("runs each package's tests from the package with its suite flags", () => {
    expect(
      runGroups([
        { test: "apps/web/lib/x.test.ts", reasons: [] },
        { test: "apps/cli/src/y.test.ts", reasons: [] },
        { test: "apps/cli/src/computer/batch.test.ts", reasons: [] },
        { test: "scripts/ci/z.test.ts", reasons: [] },
      ]),
    ).toEqual([
      { dir: ".", flags: [], files: ["./scripts/ci/z.test.ts"] },
      {
        dir: "apps/cli",
        flags: ["--isolate", "--path-ignore-patterns="],
        files: ["./src/computer/batch.test.ts"],
      },
      {
        dir: "apps/cli",
        flags: ["--parallel", "--timeout=20000"],
        files: ["./src/y.test.ts"],
      },
      {
        dir: "apps/web",
        flags: ["--parallel=2", "--timeout=20000"],
        files: ["./lib/x.test.ts"],
      },
    ]);
  });

  test("exits 0 with a clear message when no test is affected", () => {
    const result = Bun.spawnSync(
      [
        "bun",
        join(ROOT, "scripts/test-changed.ts"),
        "--files",
        "../outside-the-repository.md",
      ],
      { cwd: ROOT },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain(
      "No test file reads or imports the changed files.",
    );
  }, 30_000);

  test("selects directory imports when index.ts is deleted from a non-empty folder", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "changed-tests-idx-")));
    try {
      mkdirSync(join(dir, "src/pkg"), { recursive: true });
      writeFileSync(join(dir, "package.json"), "{}");
      writeFileSync(join(dir, "src/pkg/index.ts"), "export const value = 1;\n");
      writeFileSync(
        join(dir, "src/pkg/sibling.ts"),
        "export const other = 2;\n",
      );
      const testFile = join(dir, "src/uses-dir.test.ts");
      writeFileSync(
        testFile,
        'import { value } from "./pkg";\nconsole.log(value);\n',
      );
      unlinkSync(join(dir, "src/pkg/index.ts"));
      const selected = new TestGraph([testFile], dir)
        .select(["src/pkg/index.ts"])
        .map((entry) => entry.test);
      expect(selected).toContain("src/uses-dir.test.ts");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("keeps partial directory fallbacks when unrelated dotted literals appear", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "changed-tests-dir-")));
    try {
      mkdirSync(join(dir, "assets"), { recursive: true });
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "package.json"), "{}");
      writeFileSync(join(dir, "assets/font.ttf"), "font");
      const testFile = join(dir, "src/font.test.ts");
      writeFileSync(
        testFile,
        'import { readFileSync } from "node:fs";\nimport { join } from "node:path";\nconst tracking = "-0.02em";\nconst dir = join(import.meta.dir, "..", "assets");\nfunction load(name: string) { return readFileSync(join(dir, name), "utf8"); }\nconsole.log(tracking, load);\n',
      );
      const selected = new TestGraph([testFile], dir)
        .select(["assets/font.ttf"])
        .map((entry) => entry.test);
      expect(selected).toContain("src/font.test.ts");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
