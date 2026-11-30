import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { projectsTouching, resolveProjects } from "./check.js";
import {
  isolateCodecastDir,
  type IsolatedCodecastDir,
} from "./test-helpers/codecastDir.js";

describe("multi-program directory resolution and tsconfig matching", () => {
  let tree: string;
  let iso: IsolatedCodecastDir;

  beforeEach(() => {
    iso = isolateCodecastDir();
    tree = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "cast-check-multi-")),
    );
    fs.mkdirSync(path.join(tree, ".codecast"), { recursive: true });
    fs.mkdirSync(path.join(tree, "apps/cli/src"), { recursive: true });
    fs.mkdirSync(path.join(tree, "apps/web"), { recursive: true });
    fs.writeFileSync(
      path.join(tree, ".codecast/check.toml"),
      [
        "[projects]",
        'cli = "apps/cli/tsconfig.src.json"',
        'cli-tests = "apps/cli/tsconfig.tests.json"',
        'cli-e2e = "apps/cli/tsconfig.e2e.json"',
        'web = "apps/web/tsconfig.json"',
      ].join("\n") + "\n",
    );
    fs.writeFileSync(
      path.join(tree, "apps/cli/tsconfig.json"),
      JSON.stringify({ compilerOptions: { rootDir: "src" }, include: ["src"] }),
    );
    fs.writeFileSync(
      path.join(tree, "apps/cli/tsconfig.src.json"),
      JSON.stringify({
        include: ["src/**/*"],
        exclude: ["src/**/*.test.ts"],
      }),
    );
    fs.writeFileSync(
      path.join(tree, "apps/cli/tsconfig.tests.json"),
      JSON.stringify({
        include: ["src/**/*.test.ts"],
        exclude: ["src/**/*.e2e.test.ts"],
      }),
    );
    fs.writeFileSync(
      path.join(tree, "apps/cli/tsconfig.e2e.json"),
      JSON.stringify({
        include: ["src/**/*.e2e.test.ts"],
      }),
    );
    fs.writeFileSync(
      path.join(tree, "apps/web/tsconfig.json"),
      JSON.stringify({ include: ["**/*.ts"] }),
    );
    fs.writeFileSync(path.join(tree, "apps/cli/src/main.ts"), "export {};\n");
    fs.writeFileSync(
      path.join(tree, "apps/cli/src/main.test.ts"),
      "export {};\n",
    );
    fs.writeFileSync(
      path.join(tree, "apps/cli/src/main.e2e.test.ts"),
      "export {};\n",
    );
    fs.writeFileSync(path.join(tree, "apps/web/app.ts"), "export {};\n");
  });

  afterEach(() => {
    iso.restore();
    fs.rmSync(tree, { recursive: true, force: true });
  });

  test("resolves a directory with multiple configured programs to all of them", () => {
    expect(
      resolveProjects(tree, ["apps/cli"], tree).map((p) => p.name),
    ).toEqual(["cli", "cli-tests", "cli-e2e"]);
    expect(
      resolveProjects(tree, ["cli", "apps/cli"], tree).map((p) => p.name),
    ).toEqual(["cli", "cli-tests", "cli-e2e"]);
  });

  test("resolves dot at the repository root to all configured programs", () => {
    expect(resolveProjects(tree, ["."], tree).map((p) => p.name)).toEqual([
      "cli",
      "cli-tests",
      "cli-e2e",
      "web",
    ]);
  });

  test("matches changed files against each tsconfig parsed file list without buildinfo", () => {
    const projects = resolveProjects(tree, [], tree);
    expect(
      projectsTouching(tree, projects, ["apps/cli/src/main.ts"]).map(
        (p) => p.name,
      ),
    ).toEqual(["cli"]);
    expect(
      projectsTouching(tree, projects, ["apps/cli/src/main.test.ts"]).map(
        (p) => p.name,
      ),
    ).toEqual(["cli-tests"]);
    expect(
      projectsTouching(tree, projects, ["apps/cli/src/main.e2e.test.ts"]).map(
        (p) => p.name,
      ),
    ).toEqual(["cli-e2e"]);
  });
});
