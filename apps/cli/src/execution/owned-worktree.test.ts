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
import { resolveOwnedWorkingDirectory } from "./owned-worktree.js";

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

test("resolveOwnedWorkingDirectory creates and reuses a named git worktree", async () => {
  const repo = makeRepo();
  try {
    const request = {
      target: {
        conversationId: "conv-worktree-1",
        epoch: 1,
        requestedAgent: "claude" as const,
        transport: "sdk" as const,
        projectPath: repo,
        isolation: { isolated: true, worktreeName: "feature-owned" },
      },
    };
    const first = await resolveOwnedWorkingDirectory(request);
    expect(first).not.toBe(repo);
    expect(first).toContain("feature-owned");
    expect(existsSync(join(first, "README.md"))).toBe(true);
    const second = await resolveOwnedWorkingDirectory(request);
    expect(second).toBe(first);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
