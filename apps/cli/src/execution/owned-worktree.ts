import * as fs from "node:fs";
import * as path from "node:path";
import { execFileAsync } from "../proc.js";
import { createWorktreeLegacy } from "../worktreeLegacy.js";
import type { EnsureBindingRequest } from "./types.js";

async function resolveGitRoot(projectPath: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["rev-parse", "--show-toplevel"],
      {
        cwd: projectPath,
        encoding: "utf8",
      },
    );
    const root = stdout.trim();
    if (root) return root;
  } catch {}
  return projectPath;
}

export function defaultOwnedWorktreeName(conversationId: string): string {
  const safe = conversationId.replace(/[^A-Za-z0-9_-]/gu, "").slice(0, 12);
  return `cc-${safe || "session"}`;
}

export async function resolveOwnedWorkingDirectory(
  request: Pick<EnsureBindingRequest, "target">,
  log: (message: string) => void = () => {},
): Promise<string> {
  const { projectPath, isolation, conversationId } = request.target;
  if (!isolation?.isolated && !isolation?.worktreeName) return projectPath;
  const name =
    isolation.worktreeName?.trim() || defaultOwnedWorktreeName(conversationId);
  const gitRoot = await resolveGitRoot(projectPath);
  const manifestPath = path.join(gitRoot, ".codecast/workspace.toml");
  let workspaceError: string | undefined;
  if (fs.existsSync(manifestPath)) {
    try {
      const ws = await import("../workspace/index.js");
      const acquired = await ws.acquireWorkspace(gitRoot, name);
      if (acquired.workspace.state === "ready") {
        return ws.toWorktreeResult(acquired.workspace).worktreePath;
      }
      const failures = acquired.workspace.contract?.checks
        .filter((check) => !check.ok)
        .map(
          (check) => `${check.name}${check.reason ? `: ${check.reason}` : ""}`,
        )
        .join("; ");
      workspaceError = failures || `workspace ${name} is not ready`;
      log(`[owned-worktree] workspace ${name} not ready: ${workspaceError}`);
    } catch (error) {
      workspaceError = error instanceof Error ? error.message : String(error);
      log(`[owned-worktree] workspace ${name} failed: ${workspaceError}`);
    }
  }
  const legacy = createWorktreeLegacy(gitRoot, name, log);
  if ("error" in legacy) {
    throw new Error(workspaceError ?? legacy.error);
  }
  return legacy.worktreePath;
}
