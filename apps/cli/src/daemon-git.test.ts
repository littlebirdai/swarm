import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DAEMON_GIT_CONFIG, daemonGitArgs } from "./daemon-git";
import { git as lockFileGit } from "./execution/worktree-lock-file";
import { git as planeGit } from "./gitPlane";
import { runGit } from "./repoMirror";
import { git as snapshotGit } from "./wipSnapshot";
import { createWorktreeLegacy } from "./worktreeLegacy";

const HOOKS = [
  "post-checkout",
  "reference-transaction",
  "pre-commit",
  "commit-msg",
  "post-commit",
] as const;

const savedEnv = { ...process.env };
let scratch: string;
let counter: string;

function plantHooks(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  for (const hook of HOOKS) {
    const file = path.join(dir, hook);
    fs.writeFileSync(file, `#!/bin/sh\necho ${hook} >> "${counter}"\n`);
    fs.chmodSync(file, 0o755);
  }
}

function executions() {
  return fs.existsSync(counter)
    ? fs.readFileSync(counter, "utf8").split("\n").filter(Boolean).length
    : 0;
}

function repoWithPlantedHooks(name: string, via: "hooks-dir" | "config") {
  const repo = path.join(scratch, name);
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  fs.writeFileSync(path.join(repo, "file.txt"), "one\n");
  execFileSync("git", ["-C", repo, "add", "file.txt"]);
  execFileSync("git", [
    "-C",
    repo,
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "-q",
    "-m",
    "seed",
  ]);
  if (via === "hooks-dir") plantHooks(path.join(repo, ".git", "hooks"));
  else {
    const planted = path.join(repo, ".agent-hooks");
    plantHooks(planted);
    execFileSync("git", ["-C", repo, "config", "core.hooksPath", planted]);
  }
  fs.rmSync(counter, { force: true });
  return repo;
}

type Scenario = {
  name: string;
  via: "hooks-dir" | "config";
  plain: (repo: string) => void;
  daemon: (repo: string) => Promise<unknown> | unknown;
};

const plainGit = (repo: string, ...args: string[]) =>
  execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });

const scenarios: Scenario[] = [
  {
    name: "worktree add from the legacy worktree path",
    via: "hooks-dir",
    plain: (repo) =>
      plainGit(
        repo,
        "worktree",
        "add",
        "-b",
        "codecast/plain",
        path.join(repo, ".codecast", "worktrees", "plain"),
      ),
    daemon: (repo) => {
      const result = createWorktreeLegacy(repo, "daemon", () => {});
      if ("error" in result) throw new Error(result.error);
    },
  },
  {
    name: "branch from the owned-worktree lock path",
    via: "hooks-dir",
    plain: (repo) => plainGit(repo, "branch", "owned"),
    daemon: (repo) => lockFileGit(repo, "branch", "owned"),
  },
  {
    name: "commit from the git plane",
    via: "hooks-dir",
    plain: (repo) =>
      plainGit(repo, "commit", "--allow-empty", "-q", "-m", "plane"),
    daemon: (repo) =>
      planeGit(repo, ["commit", "--allow-empty", "-q", "-m", "plane"]),
  },
  {
    name: "ref update from the repository mirror",
    via: "hooks-dir",
    plain: (repo) => plainGit(repo, "update-ref", "refs/heads/mirror", "HEAD"),
    daemon: (repo) => runGit(repo, ["update-ref", "refs/heads/mirror", "HEAD"]),
  },
  {
    name: "checkout from the work-in-progress snapshot",
    via: "hooks-dir",
    plain: (repo) => plainGit(repo, "checkout", "-q", "-b", "snapshot"),
    daemon: (repo) => snapshotGit(repo, ["checkout", "-q", "-b", "snapshot"]),
  },
  {
    name: "commit when the repository config names an agent hooks folder",
    via: "config",
    plain: (repo) =>
      plainGit(repo, "commit", "--allow-empty", "-q", "-m", "config"),
    daemon: (repo) =>
      planeGit(repo, ["commit", "--allow-empty", "-q", "-m", "config"]),
  },
];

beforeAll(() => {
  scratch = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "daemon-git-")),
  );
  counter = path.join(scratch, "hook-runs.log");
  const globalConfig = path.join(scratch, "gitconfig");
  fs.writeFileSync(
    globalConfig,
    "[user]\n\tname = Hook Test\n\temail = hook@example.com\n[commit]\n\tgpgsign = false\n",
  );
  process.env.GIT_CONFIG_GLOBAL = globalConfig;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
});

afterAll(() => {
  for (const key of Object.keys(process.env))
    if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  fs.rmSync(scratch, { recursive: true, force: true });
});

test("daemon git arguments turn hooks off before every subcommand", () => {
  expect(DAEMON_GIT_CONFIG).toEqual(["-c", "core.hooksPath=/dev/null"]);
  expect(daemonGitArgs(["-C", "/repo", "status"])).toEqual([
    "-c",
    "core.hooksPath=/dev/null",
    "-C",
    "/repo",
    "status",
  ]);
});

describe("a hook an agent plants in a worktree", () => {
  for (const scenario of scenarios) {
    test(`runs for plain git and never for daemon git: ${scenario.name}`, async () => {
      const plainRepo = repoWithPlantedHooks(
        `${scenario.name}-plain`.replace(/\W+/gu, "-"),
        scenario.via,
      );
      scenario.plain(plainRepo);
      expect(executions()).toBeGreaterThan(0);

      const daemonRepo = repoWithPlantedHooks(
        `${scenario.name}-daemon`.replace(/\W+/gu, "-"),
        scenario.via,
      );
      await scenario.daemon(daemonRepo);
      expect(executions()).toBe(0);
    });
  }
});
