import { spawn } from "../proc.js";
import { realpathSync } from "node:fs";
import * as path from "node:path";
import type { RemoteHost } from "./session-move.js";

export type MoveFilesDeps = {
  hostFor(deviceId: string): Promise<RemoteHost | null>;
  realpath(localPath: string): string;
  rootOf(localPath: string): string;
  push(
    host: RemoteHost,
    root: string,
  ): Promise<{ remote: string; error?: string }>;
};

function pathInside(root: string, localPath: string): string[] {
  const rel = path.relative(root, localPath);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel))
    throw new Error(`${localPath} is not inside ${root}`);
  return rel ? rel.split(path.sep) : [];
}

export function movedProjectPath(
  root: string,
  localPath: string,
  remoteRoot: string,
): string {
  return path.posix.join(remoteRoot, ...pathInside(root, localPath));
}

export async function pushSessionFiles(
  localPath: string,
  toDeviceId: string,
  deps: MoveFilesDeps,
): Promise<string> {
  const local = deps.realpath(localPath);
  const root = deps.realpath(deps.rootOf(local));
  const inside = pathInside(root, local);
  const host = await deps.hostFor(toDeviceId);
  if (!host) throw new Error(`No host is registered for device ${toDeviceId}`);
  const pushed = await deps.push(host, root);
  if (pushed.error) throw new Error(pushed.error);
  return path.posix.join(pushed.remote, ...inside);
}

export async function realMoveFilesDeps(
  log: (line: string) => void,
): Promise<MoveFilesDeps> {
  const { ensureUp, hostForDevice, toRemoteHost } =
    await import("../browser/cloudHost.js");
  const { gitRootOf, isWorktree, pushPath } = await import("./session-move.js");
  return {
    async hostFor(deviceId) {
      const cloud = hostForDevice(deviceId);
      return cloud ? toRemoteHost(await ensureUp(cloud, log)) : null;
    },
    realpath: (localPath) => realpathSync.native(localPath),
    rootOf: (localPath) =>
      isWorktree(localPath) ? gitRootOf(localPath) : localPath,
    push: (host, root) => pushPath(host, root),
  };
}

export function leadsOwnGroup(): boolean {
  try {
    process.kill(-process.pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function runUntilDeadline(
  args: string[],
  deadline: number,
  invocation: { cmd: string; prefixArgs: string[] },
  leader = leadsOwnGroup(),
): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(invocation.cmd, [...invocation.prefixArgs, ...args], {
      detached: !leader,
      stdio: ["ignore", "inherit", "inherit"],
    });
    let running = true;
    const stopAtDeadline = () => {
      const group = leader ? process.pid : child.pid;
      try {
        if (running && group) process.kill(-group, "SIGKILL");
      } catch {}
    };
    const timer = setTimeout(
      stopAtDeadline,
      Math.max(0, deadline - Date.now()),
    );
    const done = (code: number) => {
      running = false;
      clearTimeout(timer);
      resolve(code);
    };
    child.on("error", () => done(1));
    child.on("exit", (code) => done(code ?? 1));
  });
}
