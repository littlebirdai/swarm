import * as path from "node:path";
import type { RemoteHost } from "./session-move.js";

export type MoveFilesDeps = {
  hostFor(deviceId: string): Promise<RemoteHost | null>;
  rootOf(localPath: string): string;
  push(
    host: RemoteHost,
    root: string,
  ): Promise<{ remote: string; error?: string }>;
};

export function movedProjectPath(
  root: string,
  localPath: string,
  remoteRoot: string,
): string {
  const rel = path.relative(root, localPath);
  if (rel.startsWith("..") || path.isAbsolute(rel))
    throw new Error(`${localPath} is not inside ${root}`);
  return rel ? path.posix.join(remoteRoot, ...rel.split(path.sep)) : remoteRoot;
}

export async function pushSessionFiles(
  localPath: string,
  toDeviceId: string,
  deps: MoveFilesDeps,
): Promise<string> {
  const host = await deps.hostFor(toDeviceId);
  if (!host) throw new Error(`No host is registered for device ${toDeviceId}`);
  const root = deps.rootOf(localPath);
  const pushed = await deps.push(host, root);
  if (pushed.error) throw new Error(pushed.error);
  return movedProjectPath(root, localPath, pushed.remote);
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
    rootOf: (localPath) =>
      isWorktree(localPath) ? gitRootOf(localPath) : localPath,
    push: (host, root) => pushPath(host, root),
  };
}
