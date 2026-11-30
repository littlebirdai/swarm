import * as fs from "node:fs";
import * as path from "node:path";
import { isValidWorktreeName } from "@codecast/agent-clients/executionBinding";
import { execFileAsync } from "../proc.js";
import { createWorktreeLegacy } from "../worktreeLegacy.js";
import type { EnsureBindingRequest } from "./types.js";

export type ResolvedOwnedWorktree = {
  readonly cwd: string;
  readonly worktree?: {
    readonly name: string;
    readonly branch: string;
    readonly path: string;
  };
};

const activeWorktreeOwners = new Map<string, string>();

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
  const safe = conversationId.replace(/[^A-Za-z0-9._-]/gu, "");
  return `cc-${safe || "session"}`;
}

export function releaseOwnedWorktreeOccupancy(conversationId: string): void {
  for (const [key, owner] of activeWorktreeOwners) {
    if (owner === conversationId) activeWorktreeOwners.delete(key);
  }
}

function claimWorktreeOccupancy(
  key: string,
  name: string,
  conversationId: string,
): void {
  const occupant = activeWorktreeOwners.get(key);
  if (occupant && occupant !== conversationId) {
    throw new Error(
      `Worktree "${name}" is already in use by session ${occupant}`,
    );
  }
  activeWorktreeOwners.set(key, conversationId);
}

export async function resolveOwnedWorktree(
  request: Pick<EnsureBindingRequest, "target">,
  log: (message: string) => void = () => {},
): Promise<ResolvedOwnedWorktree> {
  const { projectPath, isolation, conversationId } = request.target;
  if (!isolation?.isolated && !isolation?.worktreeName)
    return { cwd: projectPath };
  const rawName = isolation.worktreeName?.trim();
  const name = rawName || defaultOwnedWorktreeName(conversationId);
  if (!isValidWorktreeName(name)) {
    throw new Error(`Invalid worktree name: ${name}`);
  }
  const gitRoot = await resolveGitRoot(projectPath);
  const occupancyKey = `${gitRoot}\0${name}`;
  claimWorktreeOccupancy(occupancyKey, name, conversationId);
  try {
    const manifestPath = path.join(gitRoot, ".codecast/workspace.toml");
    let workspaceError: string | undefined;
    if (fs.existsSync(manifestPath)) {
      try {
        const ws = await import("../workspace/index.js");
        const acquired = await ws.acquireWorkspace(gitRoot, name);
        if (acquired.workspace.state === "ready") {
          const result = ws.toWorktreeResult(acquired.workspace);
          return {
            cwd: result.worktreePath,
            worktree: {
              name: result.worktreeName,
              branch: result.worktreeBranch,
              path: result.worktreePath,
            },
          };
        }
        const failures = acquired.workspace.contract?.checks
          .filter((check) => !check.ok)
          .map(
            (check) =>
              `${check.name}${check.reason ? `: ${check.reason}` : ""}`,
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
    return {
      cwd: legacy.worktreePath,
      worktree: {
        name: legacy.worktreeName,
        branch: legacy.worktreeBranch,
        path: legacy.worktreePath,
      },
    };
  } catch (error) {
    releaseOwnedWorktreeOccupancy(conversationId);
    throw error;
  }
}

export async function resolveOwnedWorkingDirectory(
  request: Pick<EnsureBindingRequest, "target">,
  log: (message: string) => void = () => {},
): Promise<string> {
  return (await resolveOwnedWorktree(request, log)).cwd;
}
