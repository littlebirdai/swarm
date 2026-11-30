import { until } from "../../../../tests/codex-driver-parity/peers.js";
import {
  canonicalName,
  roots,
  worktreeLockPath,
} from "./worktree-lock-file.js";
import { freshRunBranch } from "../lineTrialBranch.js";
import { sweepHostDisk } from "../hostDiskSweep.js";
import { pruneTree } from "../land/prune.js";
import { isolateCodecastDir } from "../test-helpers/codecastDir.js";
import { restoreRunWorktree } from "../workflow/runWorktree.js";
import { releaseWorkspace } from "../workspace/lifecycle.js";
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  readFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  defaultOwnedWorktreeName,
  releaseOwnedWorktreeOccupancy,
  resolveOwnedWorkingDirectory,
  reconcileOwnedWorktreeLocks,
  worktreeReconciliationDone,
  retireOwnedWorktree,
  worktreeHeld,
  resolveOwnedWorktree,
} from "./owned-worktree.js";
import { parseWork } from "./work-feed-parser.js";

function makeRepo(
  dir = realpathSync(mkdtempSync(join(tmpdir(), "owned-worktree-"))),
): string {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: dir,
  });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "hello\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

test("defaultOwnedWorktreeName preserves the full sanitized conversation id", () => {
  const id = "jx7c88h2zn4m5qrnaxwjsp9and8k75sy";
  expect(defaultOwnedWorktreeName(id)).toBe(`cc-${id}`);
});

test("resolveOwnedWorkingDirectory returns projectPath when no isolation is requested", async () => {
  const dir = mkdtempSync(join(tmpdir(), "owned-worktree-plain-"));
  try {
    const cwd = await resolveOwnedWorkingDirectory({
      target: {
        conversationId: "conv-1",
        epoch: 1,
        requestedAgent: "claude",
        transport: "sdk",
        projectPath: dir,
      },
    });
    expect(cwd).toBe(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveOwnedWorktree rejects invalid names and path traversal", async () => {
  const repo = makeRepo();
  try {
    for (const bad of ["../escape", "a/b", "foo..bar", "bad name"]) {
      await expect(
        resolveOwnedWorktree({
          target: {
            conversationId: "conv-bad",
            epoch: 1,
            requestedAgent: "claude",
            transport: "sdk",
            projectPath: repo,
            isolation: { isolated: true, worktreeName: bad },
          },
        }),
      ).rejects.toThrow("Invalid worktree name");
    }
    expect(() =>
      parseWork([
        {
          conversationId: "conv-bad",
          currentEpoch: 1,
          bindings: [
            {
              state: "requested",
              daemonBootMatch: true,
              request: {
                target: {
                  conversationId: "conv-bad",
                  epoch: 1,
                  requestedAgent: "claude",
                  transport: "sdk",
                  projectPath: repo,
                  isolation: { worktreeName: "../escape" },
                },
                configuration: { revision: 1 },
                ownerDeviceId: "dev",
                daemonBootId: "boot",
                protocolVersion: 1,
                requiredCapabilities: ["single-flight-binding"],
              },
            },
          ],
        },
      ]),
    ).toThrow("Invalid worktree name");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("resolveOwnedWorktree enforces occupancy across sessions and releases on cleanup", async () => {
  const repo = makeRepo();
  try {
    const requestA = {
      target: {
        conversationId: "conv-worktree-a",
        epoch: 1,
        requestedAgent: "claude" as const,
        transport: "sdk" as const,
        projectPath: repo,
        isolation: { isolated: true, worktreeName: "feature-owned" },
      },
    };
    const first = await resolveOwnedWorktree(requestA);
    expect(first.cwd).not.toBe(repo);
    expect(first.worktree?.name).toBe("feature-owned");
    expect(existsSync(join(first.cwd, "README.md"))).toBe(true);

    await expect(resolveOwnedWorktree(requestA)).rejects.toThrow("older than");
    await expect(
      resolveOwnedWorktree({ target: { ...requestA.target, epoch: 2 } }),
    ).rejects.toThrow("previous run still stopping");

    await expect(
      resolveOwnedWorktree({
        target: {
          ...requestA.target,
          conversationId: "conv-worktree-b",
        },
      }),
    ).rejects.toThrow("already in use");

    await releaseOwnedWorktreeOccupancy("conv-worktree-a", 1);
    const afterRelease = await resolveOwnedWorktree({
      target: {
        ...requestA.target,
        conversationId: "conv-worktree-b",
      },
    });
    expect(afterRelease.cwd).toBe(first.cwd);
    await releaseOwnedWorktreeOccupancy("conv-worktree-b", 1);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("resolveOwnedWorktree rejects dot, leading dash, trailing dot, and .lock names", async () => {
  const repo = makeRepo();
  try {
    for (const bad of [".", "-lead", "trail.", "branch.lock", "../escape"]) {
      await expect(
        resolveOwnedWorktree({
          target: {
            conversationId: "conv-bad-name",
            epoch: 1,
            requestedAgent: "claude",
            transport: "sdk",
            projectPath: repo,
            isolation: { isolated: true, worktreeName: bad },
          },
        }),
      ).rejects.toThrow("Invalid worktree name");
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

function target(
  conversationId: string,
  epoch: number,
  projectPath: string,
  worktreeName: string,
) {
  return {
    target: {
      conversationId,
      epoch,
      projectPath,
      requestedAgent: "claude" as const,
      transport: "sdk" as const,
      isolation: { isolated: true, worktreeName },
    },
  };
}

test("a failed workspace install frees the occupancy lock and a later epoch can launch", async () => {
  const isolated = isolateCodecastDir();
  const repo = makeRepo();
  try {
    const manifest = join(repo, ".codecast", "workspace.toml");
    mkdirSync(dirname(manifest), { recursive: true });
    writeFileSync(manifest, '[setup]\ninstall = ["exit 9"]\n');
    await expect(
      resolveOwnedWorktree(target("workspace", 1, repo, "broken")),
    ).rejects.toThrow();
    const cwd = join(repo, ".codecast", "worktrees", "broken");
    expect(existsSync(cwd)).toBe(false);
    expect(worktreeHeld(cwd)).toBe(false);
    writeFileSync(manifest, '[setup]\ninstall = ["true"]\n');
    await expect(
      resolveOwnedWorktree(target("workspace", 2, repo, "broken")),
    ).resolves.toMatchObject({ cwd });
  } finally {
    isolated.restore();
    rmSync(repo, { recursive: true, force: true });
  }
});

test("workspace release, host sweep, and land prune leave an owned worktree intact", async () => {
  const isolated = isolateCodecastDir();
  const workDir = realpathSync(mkdtempSync(join(tmpdir(), "owned-reapers-")));
  try {
    const repo = join(workDir, "checkout");
    mkdirSync(repo);
    makeRepo(repo);
    const tree = await resolveOwnedWorktree(
      target("live-holder", 1, repo, "protected-tree"),
    );
    const cwd = tree.cwd;
    await expect(releaseWorkspace(repo, "protected-tree")).rejects.toThrow(
      "held by live-holder",
    );
    expect(
      await sweepHostDisk({ workDir, inUsePaths: [], log: () => {} }),
    ).toMatchObject({
      released: [],
      kept: [{ path: cwd, reason: "Worktree is held by live-holder" }],
    });
    expect(
      await pruneTree({ path: cwd, primary: false, files: [] } as never, repo),
    ).toMatchObject({
      error: "Worktree is held by live-holder",
      archived: null,
    });
    expect(existsSync(cwd)).toBe(true);
    rmSync(cwd, { recursive: true });
    await expect(
      restoreRunWorktree(repo, "protected-tree", "codecast/protected-tree"),
    ).rejects.toThrow("held by live-holder");
    await expect(
      resolveOwnedWorktree(target("live-holder", 2, repo, "protected-tree")),
    ).rejects.toThrow("previous run still stopping");
    await releaseOwnedWorktreeOccupancy("live-holder", 1);
    await expect(
      resolveOwnedWorktree(target("live-holder", 2, repo, "protected-tree")),
    ).resolves.toMatchObject({ cwd });
  } finally {
    isolated.restore();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("a failed reconciliation key retries while other keys are released", async () => {
  const repo = makeRepo();
  try {
    const faulty = await resolveOwnedWorktree(
      target("faulty", 1, repo, "faulty"),
    );
    const healthy = await resolveOwnedWorktree(
      target("healthy", 1, repo, "healthy"),
    );
    const { directory } = roots(repo);
    const faultFile = worktreeLockPath(
      directory,
      canonicalName(faulty.cwd, directory),
    ).replace(/\.json$/u, ".flock");
    rmSync(faultFile);
    mkdirSync(faultFile);
    await reconcileOwnedWorktreeLocks([repo], "retry-one-key");
    await worktreeReconciliationDone();
    expect(worktreeHeld(healthy.cwd)).toBe(false);
    expect(worktreeHeld(faulty.cwd)).toBe(true);
    rmSync(faultFile, { recursive: true });
    await until(() => !worktreeHeld(faulty.cwd), "retry the faulty key");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a trial cannot set aside a branch whose worktree is held", async () => {
  const repo = makeRepo();
  try {
    execFileSync("git", ["branch", "-M", "main"], { cwd: repo });
    const name = "agentwatch-trial-ct-42";
    const held = await resolveOwnedWorktree(
      target("trial-holder", 1, repo, name),
    );
    const edited = join(held.cwd, "README.md");
    writeFileSync(edited, "local edits\n");
    await expect(
      freshRunBranch(repo, { name: "agentwatch_trial" }, "ct-42"),
    ).rejects.toThrow("held by trial-holder");
    expect(readFileSync(edited, "utf8")).toBe("local edits\n");
    expect(worktreeHeld(held.cwd)).toBe(true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a retirement blocked by an external Git lock preserves the worktree and its lock", async () => {
  const repo = makeRepo();
  try {
    execFileSync("git", ["branch", "-M", "main"], { cwd: repo });
    execFileSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], {
      cwd: repo,
    });
    const name = "git-locked";
    const cwd = join(repo, ".codecast", "worktrees", name);
    execFileSync("git", ["worktree", "add", "-q", "--detach", cwd], {
      cwd: repo,
    });
    execFileSync(
      "git",
      ["worktree", "lock", "--reason", "external holder", cwd],
      { cwd: repo },
    );
    await expect(
      retireOwnedWorktree({
        conversationId: "retired",
        projectPath: repo,
        worktreeName: name,
        epoch: 1,
      }),
    ).rejects.toThrow("external holder");
    expect(worktreeHeld(cwd)).toBe(true);
    expect(
      execFileSync("git", ["worktree", "list", "--porcelain"], {
        cwd: repo,
        encoding: "utf8",
      }),
    ).toContain("locked external holder");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
