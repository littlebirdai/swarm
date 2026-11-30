import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultOwnedWorktreeName,
  releaseOwnedWorktreeOccupancy,
  resolveOwnedWorkingDirectory,
  resolveOwnedWorktree,
} from "./owned-worktree.js";
import { parseWork } from "./work-feed-parser.js";

function makeRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "owned-worktree-")));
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
