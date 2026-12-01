import { describe, expect, test } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  AREAS,
  GATED_JOBS,
  WEB_FFMPEG_INPUTS,
  areaOf,
  classifyChangedPaths,
  formatScope,
  jobFlag,
  touchesPlatform,
  touchesComputer,
  computerScope,
  touchesInjection,
  injectionScope,
} from "./changed-path-scope";
import { webFfmpegInputs } from "./web-ffmpeg-inputs";

const flags = (files: string[]) => classifyChangedPaths(files).flags;

describe("areaOf", () => {
  test("maps each package to its area", () => {
    expect(areaOf("apps/cli/src/daemon.ts")).toBe("cli");
    expect(areaOf("apps/evals/src/x.ts")).toBe("evals");
    expect(areaOf("apps/web/components/DiffView.tsx")).toBe("web");
    expect(areaOf("apps/server/convex/tasks.ts")).toBe("convex");
    expect(areaOf("packages/agent-clients/src/agentClients.ts")).toBe(
      "packages",
    );
    expect(areaOf("packages/new-library/src/index.ts")).toBe("packages");
    expect(areaOf("platform/packages/engine/src/index.ts")).toBe("platform");
    expect(areaOf("platform/vendor-manifest.txt")).toBe("platform");
    expect(areaOf("apps/desktop/main.js")).toBe("electron");
    expect(areaOf("apps/playground/src/main.tsx")).toBe("playground");
    expect(areaOf("infra/convex-host/Caddyfile")).toBe("infra");
    expect(areaOf("infra/README.md")).toBe("infra");
    expect(areaOf("apps/mobile/app/index.tsx")).toBe("mobile");
    expect(areaOf("apps/browser-extension/background.js")).toBe("extension");
    expect(areaOf("apps/vscode-extension/src/extension.ts")).toBe("extension");
  });

  test("maps prose at the repo root to docs", () => {
    expect(areaOf("README.md")).toBe("docs");
    expect(areaOf("CLAUDE.md")).toBe("docs");
    expect(areaOf("docs/architecture/sync-host.md")).toBe("docs");
    expect(areaOf(".github/ISSUE_TEMPLATE/bug.md")).toBe("docs");
    expect(areaOf("QUARANTINE.md")).toBe("docs");
    expect(areaOf("plans/README.md")).toBe("docs");
  });

  test("claims nothing it does not recognise", () => {
    expect(areaOf("package.json")).toBeNull();
    expect(areaOf("bun.lock")).toBeNull();
    expect(areaOf(".github/workflows/ci.yml")).toBeNull();
    expect(areaOf("scripts/ci/changed-path-scope.ts")).toBeNull();
    expect(areaOf("scripts/deploy-all.sh")).toBeNull();
    expect(areaOf("dev.sh")).toBeNull();
    expect(areaOf("nginx.dev.conf.example")).toBeNull();
  });
});

describe("touchesPlatform", () => {
  test("claims the mirror and the manifests the mirror is derived from", () => {
    expect(touchesPlatform("platform/packages/keys/src/index.ts")).toBe(true);
    expect(touchesPlatform("platform/vendor-manifest.txt")).toBe(true);
    expect(touchesPlatform("apps/web/package.json")).toBe(true);
    expect(touchesPlatform("apps/cli/package.json")).toBe(true);
  });

  test("claims nothing else", () => {
    expect(touchesPlatform("apps/web/components/DiffView.tsx")).toBe(false);
    // Only a workspace root manifest declares an @platform dep; one nested
    // inside a package is a fixture or a bundled copy.
    expect(touchesPlatform("apps/cli/src/fixtures/package.json")).toBe(false);
    expect(touchesPlatform("package.json")).toBe(false);
    expect(touchesPlatform("docs/architecture/sync-host.md")).toBe(false);
  });
});

describe("classifyChangedPaths", () => {
  // The jobs one change runs. Each set follows from what the job's files
  // import or read (test-reach.test.ts checks those edges against the tree).
  const ran = (files: string[]) =>
    GATED_JOBS.filter((job) => flags(files)[jobFlag(job)]).sort();

  test("a docs-only change runs the cli and shared suites, which read docs/", () => {
    const result = flags(["docs/architecture/sync-host.md", "README.md"]);
    expect(result.docs).toBe(true);
    expect(ran(["docs/architecture/sync-host.md", "README.md"])).toEqual([
      "test-cli",
      "test-shared",
    ]);
    for (const area of AREAS) {
      if (area !== "docs") expect(result[area]).toBe(false);
    }
  });

  test("source files under docs still run lint", () => {
    expect(flags(["docs/examples/widget.tsx"]).run_lint).toBe(true);
  });

  test("lint config and baseline changes run lint", () => {
    expect(flags([".oxlintrc.json"]).run_lint).toBe(true);
    expect(flags(["lint-baseline.json"]).run_lint).toBe(true);
  });

  // The few web and convex test files that import cli code run in
  // test-always instead.
  test.each([
    "apps/cli/src/daemon.ts",
    "tests/codex-driver-parity/parity.test.ts",
  ])("%s runs build, lint, typecheck and the cli tests", (file) => {
    expect(ran([file])).toEqual([
      "build",
      "lint",
      "test-cli",
      "test-cli-worker-windows",
      "typecheck",
    ]);
  });

  // convex source imports web code. The cli test files that read web files
  // run in test-always instead.
  test("a web change runs lint and the web, convex and mobile tests", () => {
    expect(ran(["apps/web/components/DiffView.tsx"])).toEqual([
      "build",
      "lint",
      "test-convex",
      "test-mobile",
      "test-web",
      "typecheck",
    ]);
  });

  test("a convex change runs the convex, web, cli and mobile tests", () => {
    expect(ran(["apps/server/convex/tasks.ts"])).toEqual([
      "build",
      "lint",
      "test-cli",
      "test-convex",
      "test-mobile",
      "test-web",
      "typecheck",
    ]);
  });

  // The eval home's unit tests are a step of test-cli.
  test("an evals change runs lint, typecheck and the cli tests without forcing every job", () => {
    const scope = classifyChangedPaths(["apps/evals/src/x.ts"]);
    expect(scope.forcedBy).toEqual([]);
    expect(ran(["apps/evals/src/x.ts"])).toEqual([
      "lint",
      "test-cli",
      "typecheck",
    ]);
  });

  test.each([
    "apps/relay/src/server.ts",
    "tests/relay-grants/kernel-grant.test.ts",
  ])("a relay change runs its build, typecheck and smoke test (%s)", (path) => {
    expect(ran([path])).toEqual(["build", "lint", "test-shared", "typecheck"]);
  });

  test("a library change runs every job that reads packages", () => {
    expect(ran(["packages/inbox/src/inboxProjection.ts"])).toEqual([
      "build",
      "lint",
      "test-cli",
      "test-cli-worker-windows",
      "test-convex",
      "test-mobile",
      "test-shared",
      "test-web",
      "typecheck",
    ]);
  });

  // The vendored mirror is a dependency of every package, so a change to it
  // reaches every job that reads it, and the job that tests the mirror itself
  // (ct-49675).
  test("a vendored platform change runs every job that uses the mirror", () => {
    const result = flags(["platform/packages/engine/src/store.ts"]);
    expect(result.platform).toBe(true);
    expect(result.packages).toBe(false);
    expect(ran(["platform/packages/engine/src/store.ts"])).toEqual(
      GATED_JOBS.filter((job) => job !== "test-models").sort(),
    );
  });

  test("a workspace manifest re-checks the mirror it declares", () => {
    // The mirror's package set is read out of these files, so adopting or
    // dropping an @platform dep here is what makes the mirror wrong.
    const result = flags(["apps/web/package.json"]);
    expect(result.run_test_platform).toBe(true);
    expect(result.web).toBe(true);
    expect(result.run_lint).toBe(true);
  });

  test("changes that cannot touch the mirror leave its job alone", () => {
    expect(flags(["apps/web/components/DiffView.tsx"]).run_test_platform).toBe(
      false,
    );
    expect(flags(["apps/cli/src/daemon.ts"]).run_test_platform).toBe(false);
    expect(
      flags(["packages/agent-clients/src/agentClients.ts"]).run_test_platform,
    ).toBe(false);
    expect(flags(["docs/architecture/sync-host.md"]).run_test_platform).toBe(
      false,
    );
  });

  test("a mobile change runs lint and the mobile tests", () => {
    expect(flags(["apps/mobile/app/index.tsx"]).mobile).toBe(true);
    expect(ran(["apps/mobile/app/index.tsx"])).toEqual(["lint", "test-mobile"]);
  });

  // web imports electron's window registry, so an electron change reaches
  // every job that loads web code.
  test("an electron change runs the electron tests and everything that loads web", () => {
    const file = "apps/desktop/main.js";
    expect(flags([file]).electron).toBe(true);
    expect(ran([file])).toEqual([
      "build",
      "lint",
      "test-electron",
      "test-mobile",
      "test-web",
      "typecheck",
    ]);
  });

  test("a playground change runs build, lint, typecheck and the CLI evals entry", () => {
    const scope = classifyChangedPaths(["apps/playground/src/main.tsx"]);
    expect(scope.forcedBy).toEqual([]);
    expect(ran(["apps/playground/src/main.tsx"])).toEqual([
      "build",
      "lint",
      "test-cli",
      "typecheck",
    ]);
  });

  test("an infra change runs lint", () => {
    const scope = classifyChangedPaths([
      "infra/convex-host/Caddyfile",
      "infra/README.md",
    ]);
    expect(scope.forcedBy).toEqual([]);
    expect(scope.flags.infra).toBe(true);
    expect(ran(["infra/convex-host/Caddyfile"])).toEqual(["lint"]);
  });

  // The CLI carries the extension to cloud hosts (browser/hostExtension.ts),
  // so an extension change runs the cli tests too.
  test("an extension change runs build and the cli tests", () => {
    expect(ran(["apps/browser-extension/background.js"])).toEqual([
      "build",
      "lint",
      "test-cli",
      "test-cli-worker-windows",
    ]);
  });

  test("the electron tests rerun for the vendored @platform/desktop they require", () => {
    expect(
      flags(["platform/packages/desktop/src/index.js"]).run_test_electron,
    ).toBe(true);
    expect(flags(["apps/desktop/package.json"]).run_test_electron).toBe(true);
    expect(flags(["apps/web/components/DiffView.tsx"]).run_test_electron).toBe(
      false,
    );
    expect(
      flags(["packages/agent-clients/src/agentClients.ts"]).run_test_electron,
    ).toBe(false);
  });

  test("a model, its expectations, or its runner starts the model job", () => {
    expect(ran(["tests/models/SwarmFlow.tla"])).toEqual(["test-models"]);
    expect(ran(["tests/models/expectations.json"])).toEqual(["test-models"]);
    expect(ran(["tests/models/run-models.ts"])).toEqual([
      "lint",
      "test-models",
    ]);
    expect(ran(["docs/architecture/sync-host.md"])).not.toContain(
      "test-models",
    );
  });

  test("model flags agree for changes to models, the workflow, and Bun setup", () => {
    for (const file of [
      "tests/models/expectations.json",
      ".github/workflows/ci.yml",
      ".github/actions/setup-bun/action.yml",
    ]) {
      expect(flags([file]).models, file).toBe(true);
      expect(flags([file]).run_test_models, file).toBe(true);
    }
    for (const file of ["apps/web/components/DiffView.tsx", "bun.lock"]) {
      expect(flags([file]).models, file).toBe(false);
      expect(flags([file]).run_test_models, file).toBe(false);
    }
  });

  test("an empty diff runs everything", () => {
    const result = flags([]);
    for (const area of AREAS) expect(result[area]).toBe(true);
    for (const job of GATED_JOBS) expect(result[jobFlag(job)]).toBe(true);
    expect(classifyChangedPaths([]).forcedBy).toEqual(["empty diff"]);
  });

  test("blank lines from an empty git diff still count as empty", () => {
    expect(flags(["", "  ", "\n"]).run_test_cli).toBe(true);
  });

  test("an unrecognised path runs the dependency jobs and names itself", () => {
    const scope = classifyChangedPaths(["tools/railway/web.toml"]);
    for (const job of GATED_JOBS.filter((job) => job !== "test-models"))
      expect(scope.flags[jobFlag(job)]).toBe(true);
    expect(scope.flags.run_test_models).toBe(false);
    expect(scope.forcedBy).toEqual(["tools/railway/web.toml"]);
  });

  test("a lockfile or workflow change runs everything", () => {
    expect(flags(["bun.lock"]).run_test_web).toBe(true);
    expect(flags([".github/workflows/ci.yml"]).run_test_cli).toBe(true);
    expect(flags(["scripts/ci/changed-path-scope.ts"]).run_build).toBe(true);
  });

  test("one unrecognised path outweighs a pile of docs", () => {
    expect(flags(["README.md", "package.json"]).run_lint).toBe(true);
  });

  test("emits one key=value line per flag", () => {
    const lines = formatScope(
      classifyChangedPaths(["apps/cli/src/daemon.ts"]),
    ).split("\n");
    expect(lines).toContain("cli=true");
    expect(lines).toContain("web=false");
    expect(lines).toContain("run_test_cli=true");
    expect(lines).toContain("run_lint=true");
    expect(lines).toHaveLength(AREAS.length + GATED_JOBS.length);
  });
});

test("the classifier runs as a script and prints the flags", async () => {
  const proc = Bun.spawn(
    ["bun", new URL("./changed-path-scope.ts", import.meta.url).pathname],
    {
      stdin: new TextEncoder().encode("apps/mobile/app/index.tsx\n"),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const stdout = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  expect(stdout.split("\n")).toContain("run_test_mobile=true");
  expect(stdout.split("\n")).toContain("run_test_web=false");
});

describe("computer test scope", () => {
  test("runs for computer source, native helpers and verification scripts", () => {
    for (const file of [
      "apps/cli/src/computer/client.ts",
      "apps/cli/src/computer/__fixtures__/fakeHelper.ts",
      "apps/cli/native/computer-use-macos/Package.swift",
      "apps/cli/scripts/computer-verify.ts",
    ])
      expect(touchesComputer(file)).toBe(true);
  });

  test("does not run for unrelated CLI, web or documentation changes", () => {
    for (const file of [
      "apps/cli/src/daemon.ts",
      "apps/web/index.ts",
      "docs/README.md",
      "",
    ])
      expect(touchesComputer(file)).toBe(false);
  });

  // Same fail-closed rule as classifyChangedPaths: an empty diff is a failed
  // git command or a missing base, not a no-op.
  test("an empty diff runs the helper lane, an unrelated one skips it", () => {
    expect(computerScope([])).toBe(true);
    expect(computerScope(["", "  "])).toBe(true);
    expect(computerScope(["apps/cli/src/daemon.ts"])).toBe(false);
    expect(
      computerScope([
        "apps/cli/src/daemon.ts",
        "apps/cli/src/computer/client.ts",
      ]),
    ).toBe(true);
  });

  test("the script prints the fail-closed flag on empty input", async () => {
    const proc = Bun.spawn(
      [
        "bun",
        new URL("./changed-path-scope.ts", import.meta.url).pathname,
        "--computer-only",
      ],
      {
        stdin: new TextEncoder().encode("\n"),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const stdout = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    expect(stdout.trim()).toBe("run_test_computer=true");
  });
});

describe("injection suite scope", () => {
  test("runs for the daemon, the paste path and the agent client contract", () => {
    for (const file of [
      "apps/cli/src/daemon.ts",
      "apps/cli/src/tmuxPaste.ts",
      "packages/agent-clients/src/agentClients.ts",
    ])
      expect(touchesInjection(file)).toBe(true);
  });

  test("does not run for other files", () => {
    for (const file of [
      "apps/cli/src/daemon.test.ts",
      "apps/cli/src/index.ts",
      "docs/README.md",
      "",
    ])
      expect(touchesInjection(file)).toBe(false);
  });

  // Every commit of a push is in the list ci.yml hands over, so an injection
  // change in an earlier commit of a multi-commit push still counts.
  test("an empty diff runs the suites, an unrelated one skips them", () => {
    expect(injectionScope([])).toBe(true);
    expect(injectionScope(["", "  "])).toBe(true);
    expect(injectionScope(["apps/cli/src/index.ts"])).toBe(false);
    expect(
      injectionScope(["apps/cli/src/index.ts", "apps/cli/src/tmuxPaste.ts"]),
    ).toBe(true);
  });

  test("the script prints the flag", async () => {
    const run = async (input: string) => {
      const proc = Bun.spawn(
        [
          "bun",
          new URL("./changed-path-scope.ts", import.meta.url).pathname,
          "--injection-only",
        ],
        {
          stdin: new TextEncoder().encode(input),
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const stdout = await new Response(proc.stdout).text();
      expect(await proc.exited).toBe(0);
      return stdout.trim();
    };
    expect(await run("\n")).toBe("run_test_injection=true");
    expect(await run("apps/web/index.ts\n")).toBe("run_test_injection=false");
    expect(await run("apps/cli/src/daemon.ts\n")).toBe(
      "run_test_injection=true",
    );
  });
});

test("changes to web ffmpeg fixtures select the CLI evals entry", () => {
  for (const file of [
    "apps/web/scripts/call-e2e/frames.mjs",
    "apps/web/scripts/rig/imagediff.mjs",
  ]) {
    expect(classifyChangedPaths([file]).flags.run_test_cli).toBe(true);
  }
});

describe("the classifier in the sparse checkout of CI", () => {
  const ROOT = join(import.meta.dir, "../..");
  const workflow = Bun.YAML.parse(
    readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8"),
  ) as { jobs: Record<string, any> };
  const folders: string[] = workflow.jobs.code_paths.steps
    .find((step: any) => step.with?.["sparse-checkout"])
    .with["sparse-checkout"].trim()
    .split("\n");

  test("decides every job for a path of each area", () => {
    const tree = mkdtempSync(join(tmpdir(), "sparse-"));
    try {
      const tracked = Bun.spawnSync(["git", "ls-files", ...folders], {
        cwd: ROOT,
      })
        .stdout.toString()
        .trim()
        .split("\n");
      for (const file of tracked) {
        mkdirSync(dirname(join(tree, file)), { recursive: true });
        copyFileSync(join(ROOT, file), join(tree, file));
      }
      for (const path of [
        "apps/web/lib/foo.ts",
        "apps/mobile/x.ts",
        "apps/desktop/a.ts",
        "apps/server/convex/a.ts",
        "apps/cli/src/a.ts",
        "packages/time/src/a.ts",
        "infra/a.ts",
        "docs/a.md",
        ...WEB_FFMPEG_INPUTS,
      ]) {
        const run = Bun.spawnSync(
          [process.execPath, "scripts/ci/changed-path-scope.ts"],
          { cwd: tree, stdin: Buffer.from(`${path}\n`) },
        );
        expect(run.exitCode, `${path}: ${run.stderr}`).toBe(0);
        const lines = run.stdout.toString().trim().split("\n");
        for (const job of GATED_JOBS)
          expect(
            lines.some((line) => line.startsWith(`${jobFlag(job)}=`)),
            `${path} ${job}`,
          ).toBe(true);
      }
    } finally {
      rmSync(tree, { recursive: true, force: true });
    }
  });

  test("the web ffmpeg inputs are the ones the tests import", () => {
    expect([...WEB_FFMPEG_INPUTS].toSorted()).toEqual(
      [...webFfmpegInputs()].toSorted(),
    );
  });
});
