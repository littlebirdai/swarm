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
    fs.mkdirSync(path.join(tree, "apps/web/components"), { recursive: true });
    fs.mkdirSync(path.join(tree, "apps/server/convex/schema"), {
      recursive: true,
    });
    fs.mkdirSync(path.join(tree, "apps/server/test-helpers"), {
      recursive: true,
    });
    fs.mkdirSync(path.join(tree, "packages/edge-client/src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(tree, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { strict: true } }),
    );
    fs.writeFileSync(
      path.join(tree, ".codecast/check.toml"),
      [
        "[projects]",
        'cli = "apps/cli/tsconfig.src.json"',
        'cli-tests = "apps/cli/tsconfig.tests.json"',
        'cli-e2e = "apps/cli/tsconfig.e2e.json"',
        'web = "apps/web/tsconfig.json"',
        'convex-schema = "apps/server/convex/tsconfig.schema.json"',
        'convex = "apps/server/convex/tsconfig.json"',
        'convex-tests = "apps/server/convex/tsconfig.tests.json"',
        'packages = "packages/tsconfig.json"',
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
    fs.writeFileSync(
      path.join(tree, "apps/server/convex/tsconfig.schema.json"),
      JSON.stringify({ include: ["./schema/**/*"] }),
    );
    fs.writeFileSync(
      path.join(tree, "apps/server/convex/tsconfig.json"),
      JSON.stringify({
        include: ["./**/*", "../test-helpers/**/*"],
        exclude: ["./_generated", "./**/*.test.ts"],
      }),
    );
    fs.writeFileSync(
      path.join(tree, "apps/server/convex/tsconfig.tests.json"),
      JSON.stringify({
        extends: "./tsconfig.json",
        include: ["./**/*.test.ts", "../test-helpers/**/*"],
        exclude: ["./_generated"],
      }),
    );
    fs.writeFileSync(
      path.join(tree, "packages/tsconfig.json"),
      JSON.stringify({ include: ["*/src/**/*"] }),
    );
    fs.writeFileSync(
      path.join(tree, "packages/edge-client/tsconfig.json"),
      JSON.stringify({ include: ["src/**/*"] }),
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
    fs.writeFileSync(
      path.join(tree, "apps/web/components/app.ts"),
      "export {};\n",
    );
    fs.writeFileSync(
      path.join(tree, "apps/server/convex/schema/tasks.ts"),
      "export {};\n",
    );
    fs.writeFileSync(
      path.join(tree, "apps/server/convex/functions.ts"),
      "export {};\n",
    );
    fs.writeFileSync(
      path.join(tree, "apps/server/convex/functions.test.ts"),
      "export {};\n",
    );
    fs.writeFileSync(
      path.join(tree, "apps/server/test-helpers/rows.testkit.ts"),
      "export {};\n",
    );
    fs.writeFileSync(
      path.join(tree, "packages/edge-client/src/client.ts"),
      "export {};\n",
    );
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

  test("resolves dot at the repository root to all configured programs, but scopes dot in subdirectories", () => {
    expect(resolveProjects(tree, ["."], tree).map((p) => p.name)).toEqual([
      "cli",
      "cli-tests",
      "cli-e2e",
      "web",
      "convex-schema",
      "convex",
      "convex-tests",
      "packages",
    ]);
    expect(
      resolveProjects(tree, ["."], path.join(tree, "packages/edge-client")).map(
        (p) => p.name,
      ),
    ).toEqual(["packages-edge-client"]);
    expect(
      resolveProjects(tree, ["."], path.join(tree, "apps/cli")).map(
        (p) => p.name,
      ),
    ).toEqual(["cli", "cli-tests", "cli-e2e"]);
    expect(() =>
      resolveProjects(tree, ["."], path.join(tree, "apps/web/components")),
    ).toThrow(/unknown project '\.'/);
  });

  test("selects test programs on CLI source edits when tsbuildinfo is absent, while scoping test edits", () => {
    const projects = resolveProjects(tree, [], tree);
    expect(
      projectsTouching(tree, projects, ["apps/cli/src/main.ts"]).map(
        (p) => p.name,
      ),
    ).toEqual(["cli", "cli-tests", "cli-e2e"]);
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

  test("selects only the Convex test program for a server test edit", () => {
    const projects = resolveProjects(tree, [], tree);
    expect(
      projectsTouching(tree, projects, [
        "apps/server/convex/functions.test.ts",
      ]).map((p) => p.name),
    ).toEqual(["convex-tests"]);
    expect(
      projectsTouching(tree, projects, [
        "apps/server/test-helpers/rows.testkit.ts",
      ]).map((p) => p.name),
    ).toEqual(["convex", "convex-tests"]);
    expect(
      projectsTouching(tree, projects, ["apps/server/convex/functions.ts"]).map(
        (p) => p.name,
      ),
    ).toEqual(["convex", "convex-tests"]);
  });

  test("maps deleted files to their enclosing programs instead of returning empty", () => {
    const projects = resolveProjects(tree, [], tree);
    expect(
      projectsTouching(tree, projects, ["apps/cli/src/deleted.ts"]).map(
        (p) => p.name,
      ),
    ).toEqual(["cli", "cli-tests", "cli-e2e"]);
    expect(
      projectsTouching(tree, projects, [
        "packages/edge-client/src/deleted.ts",
      ]).map((p) => p.name),
    ).toEqual(["packages"]);
    expect(
      projectsTouching(tree, projects, ["apps/web/components/Deleted.tsx"]).map(
        (p) => p.name,
      ),
    ).toEqual(["web"]);
    expect(
      projectsTouching(tree, projects, [
        "apps/server/convex/schema/deleted.ts",
      ]).map((p) => p.name),
    ).toEqual(["convex-schema", "convex", "convex-tests"]);
  });
});
