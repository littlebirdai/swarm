import * as fs from "node:fs";
import * as path from "node:path";
import { dlopen, FFIType, read } from "bun:ffi";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  linkSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export type WorktreeEpoch = { epoch: number; pid?: number; pidStart?: string };
export type WorktreeLock = {
  path: string;
  phase: "creating" | "held" | "retiring";
  holder: "conversation" | "cli";
  conversationId: string;
  epochs: WorktreeEpoch[];
  maxEpoch: number;
  deviceId: string;
  osBootId: string;
  bootId: string;
  generation: number;
};

const darwin = process.platform === "darwin";
const libc = dlopen(darwin ? "libSystem.B.dylib" : "libc.so.6", {
  flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  [darwin ? "__error" : "__errno_location"]: { args: [], returns: FFIType.ptr },
});

const mutexes = new Map<string, Promise<void>>();

export function worktreeLockPath(directory: string, key: string): string {
  return join(
    directory,
    createHash("sha256").update(key).digest("hex") + ".json",
  );
}

export function readWorktreeLock(file: string): WorktreeLock | undefined {
  try {
    const row = JSON.parse(readFileSync(file, "utf8")) as WorktreeLock;
    if (
      !row ||
      typeof row.path !== "string" ||
      worktreeLockPath(dirname(file), row.path) !== file ||
      !["creating", "held", "retiring"].includes(row.phase) ||
      !["conversation", "cli"].includes(row.holder) ||
      ![row.conversationId, row.deviceId, row.osBootId, row.bootId].every(
        (value) => typeof value === "string" && value.length > 0,
      ) ||
      !Number.isSafeInteger(row.generation) ||
      row.generation < 1 ||
      !Number.isSafeInteger(row.maxEpoch) ||
      row.maxEpoch < 0 ||
      !Array.isArray(row.epochs) ||
      row.epochs.some(
        (entry) =>
          !entry ||
          !Number.isSafeInteger(entry.epoch) ||
          entry.epoch < 0 ||
          entry.epoch > row.maxEpoch ||
          (entry.pid !== undefined
            ? !Number.isSafeInteger(entry.pid) ||
              entry.pid < 1 ||
              typeof entry.pidStart !== "string" ||
              !entry.pidStart
            : entry.pidStart !== undefined),
      )
    )
      throw new Error("Invalid lock record");
    return row;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error(
      `The lock file ${file} cannot be read. Use the operator force-unlock command`,
      { cause: error },
    );
  }
}

export async function withWorktreeLock<T>(
  file: string,
  name: string,
  operation: () => T,
): Promise<T> {
  const previous = mutexes.get(file);
  const { promise, resolve } = Promise.withResolvers<void>();
  mutexes.set(file, promise);
  await previous;
  try {
    const fd = openSync(file.replace(/\.json$/u, ".flock"), "a", 0o600);
    try {
      const deadline = performance.now() + 5_000;
      while (libc.symbols.flock(fd, 2 | 4) !== 0) {
        const errno = read.i32(
          libc.symbols[darwin ? "__error" : "__errno_location"]()!,
          0,
        );
        if (errno !== (darwin ? 35 : 11) && errno !== 4) {
          throw new Error(`Cannot lock worktree ${name}: flock errno ${errno}`);
        }
        if (performance.now() >= deadline)
          throw new Error(`The lock of worktree ${name} is busy`);
        await Bun.sleep(10);
      }
      return operation();
    } finally {
      closeSync(fd);
    }
  } finally {
    resolve();
    if (mutexes.get(file) === promise) mutexes.delete(file);
  }
}

function syncDirectory(file: string): void {
  const fd = openSync(dirname(file), "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function writeWorktreeLock(
  file: string,
  expected: WorktreeLock | undefined,
  next: WorktreeLock | undefined,
  bootId: string,
): boolean {
  const current = readWorktreeLock(file);
  if (
    current?.generation !== expected?.generation ||
    current?.bootId !== expected?.bootId ||
    (current && current.bootId !== bootId)
  )
    return false;
  if (!next) {
    if (current) removeWorktreeLock(file);
    return true;
  }
  const temp = `${file}.tmp-${process.pid}-${randomUUID()}`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(
        fd,
        JSON.stringify({ ...next, generation: (current?.generation ?? 0) + 1 }),
      );
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (current) renameSync(temp, file);
    else linkSync(temp, file);
  } finally {
    try {
      unlinkSync(temp);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  syncDirectory(file);
  return true;
}

export function removeWorktreeLock(file: string): void {
  unlinkSync(file);
  syncDirectory(file);
}

const caseSensitivity = new Map<string, boolean>();

export function git(root: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: root,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (!result.success)
    throw new Error(
      result.stderr.toString("utf8").trim() ||
        `Git exited with status ${result.exitCode}`,
    );
  return result.stdout.toString("utf8").trim();
}

export function roots(projectPath: string): {
  root: string;
  directory: string;
} {
  try {
    const root = fs.realpathSync(
      git(projectPath, "rev-parse", "--show-toplevel"),
    );
    const common = fs.realpathSync(
      path.resolve(root, git(root, "rev-parse", "--git-common-dir")),
    );
    return { root, directory: path.join(common, "codecast-locks") };
  } catch (error) {
    throw new Error(
      `Cannot resolve the git root of ${projectPath}: ${String(error)}`,
    );
  }
}

export function canonicalName(cwd: string, directory: string): string {
  let real: string;
  try {
    real = fs.realpathSync(cwd);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    real = path.join(fs.realpathSync(path.dirname(cwd)), path.basename(cwd));
  }
  let insensitive = caseSensitivity.get(directory);
  if (insensitive === undefined) {
    fs.mkdirSync(directory, { recursive: true });
    const name = `.case-probe-${randomUUID()}`;
    const probe = path.join(directory, name);
    fs.writeFileSync(probe, "", { flag: "wx" });
    try {
      insensitive = fs.existsSync(path.join(directory, name.toUpperCase()));
      caseSensitivity.set(directory, insensitive);
    } finally {
      fs.unlinkSync(probe);
    }
  }
  return insensitive ? real.toLowerCase() : real;
}
