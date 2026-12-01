import {
  groupAlive,
  osBootId,
  processIdentity,
} from "@codecast/provider-adapter/process-identity";
import { deviceId } from "../remote/device.js";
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
import { daemonGitArgs } from "../daemon-git.js";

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
function openFlock() {
  if (process.platform === "win32")
    throw new Error("Owned worktree locks require flock");
  return dlopen(darwin ? "libSystem.B.dylib" : "libc.so.6", {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    [darwin ? "__error" : "__errno_location"]: {
      args: [],
      returns: FFIType.ptr,
    },
  });
}

let flock: ReturnType<typeof openFlock> | undefined;

export class WorktreeWaitError extends Error {
  override name = "WorktreeWaitError";
}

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
    const libc = (flock ??= openFlock());
    fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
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
          throw new WorktreeWaitError(`The lock of worktree ${name} is busy`);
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
    else
      try {
        linkSync(temp, file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw error;
      }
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
  const result = Bun.spawnSync(["git", ...daemonGitArgs(args)], {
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

export function gitWorktreePath(
  root: string,
  directory: string,
  key: string,
): { cwd: string; locked: boolean } | undefined {
  for (const entry of git(root, "worktree", "list", "--porcelain", "-z").split(
    "\0\0",
  )) {
    const [label, ...attributes] = entry.split("\0");
    if (!label?.startsWith("worktree ")) continue;
    const cwd = label.slice("worktree ".length);
    try {
      if (canonicalName(cwd, directory) === key)
        return {
          cwd,
          locked: attributes.some((value) => /^locked(?: |$)/u.test(value)),
        };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

export type Location = {
  cwd: string;
  key: string;
  directory: string;
  file: string;
  name: string;
  root?: string;
};
type WorktreeState =
  | { kind: "free" }
  | {
      kind:
        | "creating"
        | "held"
        | "missing_on_disk"
        | "retiring"
        | "crash_surviving"
        | "foreign";
      row: WorktreeLock;
    };
export type WorktreeEvent =
  | {
      kind: "claim";
      conversationId: string;
      epoch: number;
      cli?: { pid: number; pidStart: string };
    }
  | { kind: "adopt"; expected: WorktreeLock; live: WorktreeLock["epochs"] }
  | { kind: "discard"; expected: WorktreeLock; removePartial?: true }
  | { kind: "force"; expected: WorktreeLock | "corrupt" }
  | { kind: "cli_done"; conversationId: string; epoch: 0; pidStart: string }
  | { kind: "retire"; conversationId: string; epoch: number }
  | { kind: "created"; conversationId: string; epoch: number }
  | {
      kind: "open";
      conversationId: string;
      epoch: number;
      pid: number;
      pidStart: string;
    }
  | {
      kind: "release" | "create_failed";
      conversationId: string;
      epoch: number;
    };

export function stateOf(
  loc: Location,
  row: WorktreeLock | undefined,
  bootId: string,
): WorktreeState {
  if (!row) return { kind: "free" };
  if (row.deviceId !== deviceId()) return { kind: "foreign", row };
  if (row.bootId !== bootId) return { kind: "crash_surviving", row };
  if (row.phase === "held" && !fs.existsSync(loc.cwd))
    return { kind: "missing_on_disk", row };
  return { kind: row.phase, row };
}

export function transitionWorktree(
  state: WorktreeState,
  event: WorktreeEvent,
  loc: Location,
  bootId: string,
): WorktreeLock | undefined {
  if (event.kind === "force" || event.kind === "discard") return;
  if (event.kind === "adopt")
    return { ...event.expected, bootId, epochs: event.live };
  if (event.kind === "cli_done") {
    if (state.kind === "free") return;
    const { row } = state;
    if (
      state.kind !== "foreign" &&
      row.holder === "cli" &&
      row.conversationId === event.conversationId &&
      row.epochs.some(
        (entry) =>
          entry.pid === process.pid && entry.pidStart === event.pidStart,
      )
    )
      return;
    return row;
  }
  const { name, key } = loc;
  const { conversationId, epoch } = event;
  if (event.kind === "retire") {
    if (
      state.kind === "retiring" &&
      state.row.conversationId === conversationId
    )
      return state.row;
    if (
      state.kind === "free" ||
      ((state.kind === "held" || state.kind === "missing_on_disk") &&
        state.row.conversationId === conversationId &&
        state.row.epochs.length === 1 &&
        state.row.epochs[0]?.epoch === epoch)
    ) {
      return {
        path: key,
        phase: "retiring",
        holder: "conversation",
        conversationId,
        epochs: [],
        maxEpoch: epoch,
        deviceId: deviceId(),
        osBootId: osBootId(),
        bootId,
        generation: state.kind === "free" ? 1 : state.row.generation,
      };
    }
    throw new Error(
      `Worktree ${name} cannot retire while another run holds it`,
    );
  }
  if (event.kind === "claim") {
    if (state.kind === "free") {
      return {
        path: key,
        phase: !loc.root || fs.existsSync(loc.cwd) ? "held" : "creating",
        holder: event.cli ? "cli" : "conversation",
        conversationId,
        epochs: [{ epoch, ...event.cli }],
        maxEpoch: epoch,
        deviceId: deviceId(),
        osBootId: osBootId(),
        bootId,
        generation: 1,
      };
    }
    const row = state.row;
    if (state.kind === "foreign")
      throw new Error(`Worktree ${name} is in use on device ${row.deviceId}`);
    if (state.kind === "crash_surviving")
      throw new WorktreeWaitError(`Worktree ${name} is being reconciled`);
    if (row.conversationId !== conversationId)
      throw new Error(
        `Worktree ${name} is already in use by session ${row.conversationId}`,
      );
    if (state.kind === "retiring")
      throw new WorktreeWaitError(`Worktree ${name} is being removed`);
    if (row.epochs.some((entry) => epochAlive(row, entry)))
      throw new WorktreeWaitError(
        `Worktree ${name}: previous run still stopping`,
      );
    if (epoch <= row.maxEpoch)
      throw new Error(
        `Epoch ${epoch} of ${conversationId} is older than the epoch that holds worktree ${name}`,
      );
    if (state.kind === "creating")
      throw new WorktreeWaitError(`Worktree ${name} is being created`);
    if (row.epochs.length)
      throw new WorktreeWaitError(
        `Worktree ${name}: previous run still stopping`,
      );
    return {
      ...row,
      epochs: [...row.epochs, { epoch }],
      maxEpoch: epoch,
      phase: state.kind === "missing_on_disk" ? "creating" : "held",
    };
  }
  if (state.kind === "free") return;
  const row = state.row;
  if (
    state.kind === "foreign" ||
    state.kind === "crash_surviving" ||
    row.conversationId !== conversationId ||
    !row.epochs.some((entry) => entry.epoch === epoch)
  )
    return row;
  if (event.kind === "created") return { ...row, phase: "held" };
  if (event.kind === "open") {
    return {
      ...row,
      epochs: row.epochs.map((entry) =>
        entry.epoch === epoch
          ? { epoch, pid: event.pid, pidStart: event.pidStart }
          : entry,
      ),
    };
  }
  const epochs = row.epochs.filter((entry) => entry.epoch !== epoch);
  if (epochs.length === 0 && row.phase !== "retiring") return;
  return {
    ...row,
    epochs,
    phase: event.kind === "create_failed" ? "held" : row.phase,
  };
}

export function epochAlive(
  row: WorktreeLock,
  entry: WorktreeLock["epochs"][number],
): boolean {
  if (
    row.osBootId !== osBootId() ||
    entry.pid === undefined ||
    entry.pidStart === undefined
  )
    return false;
  if (row.holder === "conversation")
    return groupAlive(entry.pid, entry.pidStart);
  const current = processIdentity(entry.pid);
  return current?.start === entry.pidStart && !current.state.startsWith("Z");
}
