import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isValidWorktreeName } from "@codecast/agent-clients/executionBinding";
import { deviceId } from "../remote/device.js";
import {
  groupAlive,
  killOwnedGroup,
  osBootId,
  processIdentity,
} from "@codecast/provider-adapter/process-identity";
import {
  canonicalName,
  git,
  roots,
  readWorktreeLock,
  removeWorktreeLock,
  withWorktreeLock,
  worktreeLockPath,
  writeWorktreeLock,
  type WorktreeLock,
} from "./worktree-lock-file.js";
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

type Location = {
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
type WorktreeEvent =
  | {
      kind: "claim";
      conversationId: string;
      epoch: number;
      cli?: { pid: number; pidStart: string };
    }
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

const reconciliations = new Map<string, Promise<void>>();
const recoveryTasks = new Set<Promise<boolean>>();
const stuckLocks = new Map<string, WorktreeLock>();
const claimedPaths = new Map<string, Map<number, Location>>();
let defaultBootId: string = randomUUID();
let processLockDirectory: string | undefined;
type StuckReporter = (
  id: string,
  epoch: number,
  pid: number,
  worktree?: string,
  clear?: boolean,
) => Promise<void>;
let onStuckProcess: StuckReporter = async () => {};

function location(
  projectPath: string,
  name: string,
): Location & { root: string } {
  const { root, directory } = roots(projectPath);
  const parent = path.join(root, ".codecast", "worktrees");
  fs.mkdirSync(parent, { recursive: true });
  const cwd = path.join(parent, name);
  const key = canonicalName(cwd, directory);
  return {
    cwd,
    key,
    directory,
    file: worktreeLockPath(directory, key),
    name,
    root,
  };
}

export function defaultOwnedWorktreeName(conversationId: string): string {
  const safe = conversationId.replace(/[^A-Za-z0-9._-]/gu, "");
  return `cc-${safe || "session"}`;
}

function stateOf(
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

function transitionWorktree(
  state: WorktreeState,
  event: WorktreeEvent,
  loc: Location,
  bootId: string,
): WorktreeLock | undefined {
  const { name, key } = loc;
  const { conversationId, epoch } = event;
  if (event.kind === "retire") {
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
      throw new Error(`Worktree ${name} is being reconciled`);
    if (row.conversationId !== conversationId)
      throw new Error(
        `Worktree ${name} is already in use by session ${row.conversationId}`,
      );
    if (state.kind === "retiring")
      throw new Error(`Worktree ${name} is being removed`);
    if (epoch <= row.maxEpoch)
      throw new Error(
        `Epoch ${epoch} of ${conversationId} is older than the epoch that holds worktree ${name}`,
      );
    if (state.kind === "creating")
      throw new Error(`Worktree ${name} is being created`);
    if (row.epochs.length)
      throw new Error(`Worktree ${name}: previous run still stopping`);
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

function unlock(loc: Location): void {
  if (!loc.root) return;
  const marked = git(loc.root, "worktree", "list", "--porcelain")
    .split("\n\n")
    .some(
      (entry) =>
        entry.split("\n")[0] === `worktree ${loc.cwd}` &&
        /^locked(?: |$)/mu.test(entry),
    );
  if (marked) git(loc.root, "worktree", "unlock", loc.cwd);
}

function mark(loc: Location, row: WorktreeLock): void {
  if (!loc.root) return;
  unlock(loc);
  git(
    loc.root,
    "worktree",
    "lock",
    "--reason",
    `codecast ${row.conversationId} pid ${row.epochs.at(-1)?.pid ?? process.pid}`,
    loc.cwd,
  );
}

function update(
  loc: Location,
  event: WorktreeEvent,
  bootId: string,
): Promise<WorktreeLock | undefined> {
  return withWorktreeLock(loc.file, loc.name, () => {
    const old = readWorktreeLock(loc.file);
    if (
      (event.kind === "release" || event.kind === "retire") &&
      old?.conversationId === event.conversationId &&
      old.epochs.some(
        (entry) => entry.epoch === event.epoch && epochAlive(old, entry),
      )
    ) {
      throw new Error(`Worktree ${loc.name}: previous run still stopping`);
    }
    const next = transitionWorktree(
      stateOf(loc, old, bootId),
      event,
      loc,
      bootId,
    );
    if (next === old) return next;
    if (old && (!next || (next.phase !== "held" && old.phase === "held")))
      unlock(loc);
    if (!writeWorktreeLock(loc.file, old, next, bootId))
      throw new Error(`Worktree ${loc.name} changed during ${event.kind}`);
    if (next?.phase === "held" && fs.existsSync(loc.cwd)) mark(loc, next);
    return next;
  });
}

async function finishRetirement(
  loc: Location,
  row: WorktreeLock,
): Promise<void> {
  const { releaseSessionWorktree } = await import("../worktreeGc.js");
  await releaseSessionWorktree(
    loc.cwd,
    undefined,
    undefined,
    undefined,
    row.conversationId,
  );
  await withWorktreeLock(loc.file, loc.name, () => {
    const current = readWorktreeLock(loc.file);
    if (current?.bootId !== row.bootId || current.generation !== row.generation)
      return;
    unlock(loc);
    writeWorktreeLock(loc.file, row, undefined, row.bootId);
  });
}

export async function retireOwnedWorktree(input: {
  projectPath: string;
  conversationId: string;
  epoch: number;
  worktreeName: string;
}): Promise<void> {
  const { projectPath, conversationId, epoch, worktreeName: name } = input;
  if (!isValidWorktreeName(name))
    throw new Error(`Invalid worktree name: ${name}`);
  const loc = location(projectPath, name);
  await reconcileDirectory(loc.root, loc.directory);
  const next = await update(
    loc,
    { kind: "retire", conversationId, epoch },
    defaultBootId,
  );
  const row = readWorktreeLock(loc.file);
  if (next && row?.phase === "retiring") await finishRetirement(loc, row);
}

export async function releaseOwnedWorktreeOccupancy(
  conversationId: string,
  epoch: number,
  retire = false,
): Promise<void> {
  const byEpoch = claimedPaths.get(conversationId);
  const loc = byEpoch?.get(epoch);
  if (!loc) return;
  if (retire) {
    const next = await update(
      loc,
      { kind: "retire", conversationId, epoch },
      defaultBootId,
    );
    const row = readWorktreeLock(loc.file);
    if (next && row?.phase === "retiring") await finishRetirement(loc, row);
  } else {
    await update(
      loc,
      { kind: "release", conversationId, epoch },
      defaultBootId,
    );
  }
  byEpoch!.delete(epoch);
  if (!byEpoch!.size) claimedPaths.delete(conversationId);
}

export function ownedWorktreeCwd(conversationId: string): string | undefined {
  return [...(claimedPaths.get(conversationId)?.values() ?? [])]
    .filter(({ root }) => root)
    .at(-1)?.cwd;
}

export async function prepareOwnedProcess(
  conversationId: string,
  epoch: number,
): Promise<void> {
  const stuck = stuckLocks.get(conversationId);
  if (stuck?.epochs.some((entry) => epochAlive(stuck, entry)))
    throw new Error("previous run still stopping");
  const known = claimedPaths.get(conversationId)?.get(epoch);
  if (!known && !processLockDirectory) return;
  const name = JSON.stringify([conversationId, epoch]);
  const directory = processLockDirectory;
  let loc = known;
  if (!loc && directory) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const key = path.join(directory, Buffer.from(name).toString("base64url"));
    loc = {
      directory,
      name,
      key,
      file: worktreeLockPath(directory, key),
      cwd: key,
    };
    await update(loc, { kind: "claim", conversationId, epoch }, defaultBootId);
    const byEpoch =
      claimedPaths.get(conversationId) ?? new Map<number, Location>();
    byEpoch.set(epoch, loc);
    claimedPaths.set(conversationId, byEpoch);
  }
  if (!loc) return;
  const row = readWorktreeLock(loc.file);
  if (row?.epochs.some((entry) => epochAlive(row, entry)))
    throw new Error(`Worktree ${loc.name}: previous run still stopping`);
}

export async function recordOwnedWorktreeProcess(
  conversationId: string,
  epoch: number,
  pid: number,
): Promise<void> {
  const loc = claimedPaths.get(conversationId)?.get(epoch);
  if (!loc) return;
  const pidStart = processIdentity(pid)?.start;
  if (!pidStart)
    throw new Error(`Cannot read the identity of worktree process ${pid}`);
  await update(
    loc,
    { kind: "open", conversationId, epoch, pid, pidStart },
    defaultBootId,
  );
}

function epochAlive(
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

function observeReconciledLock(loc: Location, row: WorktreeLock): void {
  const poll = async () => {
    const current = readWorktreeLock(loc.file);
    if (
      !current ||
      current.bootId !== row.bootId ||
      current.generation !== row.generation
    )
      return;
    if (row.epochs.some((entry) => epochAlive(row, entry))) {
      setTimeout(() => void poll().catch(report), 30_000).unref();
      return;
    }
    await withWorktreeLock(loc.file, loc.name, () => {
      const latest = readWorktreeLock(loc.file);
      if (latest?.bootId !== row.bootId || latest.generation !== row.generation)
        return;
      unlock(loc);
      writeWorktreeLock(loc.file, row, undefined, row.bootId);
    });
    if (row.holder === "conversation") {
      stuckLocks.delete(row.conversationId);
      const { epoch, pid } = row.epochs[0]!;
      await onStuckProcess(
        row.conversationId,
        epoch,
        pid!,
        loc.root ? loc.name : undefined,
        true,
      );
    }
  };
  const report = (error: unknown) => console.error(String(error));
  setTimeout(() => void poll().catch(report), 30_000).unref();
}

async function settleOldLock(
  loc: Location,
  row: WorktreeLock,
): Promise<boolean> {
  await Bun.sleep(0);
  let live = row.epochs.filter((entry) => epochAlive(row, entry));
  if (row.holder === "conversation") {
    for (const delay of [5_000, 30_000]) {
      if (!live.length) break;
      for (const { pid, pidStart } of live) {
        try {
          killOwnedGroup(pid!, pidStart!);
        } catch (error) {
          console.error(String(error));
        }
      }
      const deadline = performance.now() + delay;
      while (live.length && performance.now() < deadline) {
        await Bun.sleep(50);
        live = live.filter((entry) => epochAlive(row, entry));
      }
    }
  }
  if (row.holder === "conversation" && live.length) {
    stuckLocks.set(row.conversationId, row);
    await onStuckProcess(
      row.conversationId,
      live[0]!.epoch,
      live[0]!.pid!,
      loc.root ? loc.name : undefined,
    );
  }
  if (row.phase === "retiring" && !live.length) {
    await finishRetirement(loc, row);
    return true;
  }
  await withWorktreeLock(loc.file, loc.name, () => {
    const current = readWorktreeLock(loc.file);
    if (current?.bootId !== row.bootId || current.generation !== row.generation)
      return;
    if (live.length) {
      if (row.holder === "cli") {
        observeReconciledLock(loc, row);
        return;
      }
      const adopted = { ...row, bootId: defaultBootId, epochs: live };
      if (writeWorktreeLock(loc.file, row, adopted, row.bootId)) {
        observeReconciledLock(loc, {
          ...adopted,
          generation: row.generation + 1,
        });
      }
      return;
    }
    unlock(loc);
    if (row.phase === "creating" && loc.root)
      fs.rmSync(loc.cwd, { recursive: true, force: true });
    writeWorktreeLock(loc.file, row, undefined, row.bootId);
  });
  return true;
}

function reconcileDirectory(
  root: string | undefined,
  directory: string,
): Promise<void> {
  const existing = reconciliations.get(directory);
  if (existing) return existing;
  const scan = Promise.resolve().then(() => {
    if (!fs.existsSync(directory)) return;
    for (const name of fs.readdirSync(directory)) {
      const file = path.join(directory, name);
      const temporary = /^[a-f0-9]{64}\.json\.tmp-(\d+)-/u.exec(name);
      if (temporary && !processIdentity(Number(temporary[1])))
        fs.rmSync(file, { force: true });
      if (!/^[a-f0-9]{64}\.json$/u.test(name)) continue;
      let row: WorktreeLock | undefined;
      try {
        row = readWorktreeLock(file);
      } catch (error) {
        console.error(String(error));
        continue;
      }
      if (!row || row.deviceId !== deviceId() || row.bootId === defaultBootId)
        continue;
      const loc = {
        root,
        directory,
        file,
        cwd: row.path,
        key: row.path,
        name: path.basename(row.path),
      };
      recoveryTasks.add(
        settleOldLock(loc, row).catch((error) => {
          console.error(String(error));
          return false;
        }),
      );
    }
  });
  reconciliations.set(directory, scan);
  return scan;
}

export async function reconcileOwnedWorktreeLocks(
  projects: readonly string[],
  bootId = defaultBootId,
  processDirectory?: string,
  reportStuck?: StuckReporter,
): Promise<void> {
  claimedPaths.clear();
  if (defaultBootId !== bootId) {
    reconciliations.clear();
    recoveryTasks.clear();
    stuckLocks.clear();
    defaultBootId = bootId;
  }
  processLockDirectory = processDirectory;
  if (reportStuck) onStuckProcess = reportStuck;
  if (processDirectory) await reconcileDirectory(undefined, processDirectory);
  await Promise.all(
    projects.map(async (project) => {
      let repo: ReturnType<typeof roots>;
      try {
        repo = roots(project);
      } catch {
        return;
      }
      await reconcileDirectory(repo.root, repo.directory);
    }),
  );
}

export async function worktreeReconciliationDone(): Promise<boolean> {
  return (await Promise.all(recoveryTasks)).every(Boolean);
}

export function worktreeHolder(
  worktree: string,
  allow?: { conversationId: string; phase: WorktreeLock["phase"] },
): string | undefined {
  try {
    let dir = worktree;
    while (!fs.existsSync(dir)) {
      const parent = path.dirname(dir);
      if (parent === dir) return;
      dir = parent;
    }
    const { directory } = roots(dir);
    if (!fs.existsSync(directory) || !fs.existsSync(path.dirname(worktree)))
      return;
    const key = canonicalName(worktree, directory);
    const row = readWorktreeLock(worktreeLockPath(directory, key));
    if (
      row &&
      (row.conversationId !== allow?.conversationId ||
        row.phase !== allow.phase)
    )
      return row.conversationId;
  } catch (error) {
    return String(error);
  }
}

export function worktreeHeld(worktree: string): boolean {
  return worktreeHolder(worktree) !== undefined;
}

export function repositoryHasWorktreeLocks(repo: string): boolean {
  try {
    const { directory } = roots(repo);
    return (
      fs.existsSync(directory) &&
      fs
        .readdirSync(directory)
        .some((name) => /^[a-f0-9]{64}\.json$/u.test(name))
    );
  } catch {
    return true;
  }
}

export async function withCliWorktreeClaim<T>(
  project: string,
  name: string,
  operation: (holder: string) => Promise<T>,
): Promise<T> {
  if (!isValidWorktreeName(name))
    throw new Error(`Invalid worktree name: ${name}`);
  const loc = location(project, name);
  const bootId = defaultBootId;
  const pid = process.pid;
  const pidStart = processIdentity(pid)?.start;
  if (!pidStart)
    throw new Error(`Cannot read the identity of worktree process ${pid}`);
  const conversationId = `cli:${pid}`;
  await update(
    loc,
    { kind: "claim", conversationId, epoch: 0, cli: { pid, pidStart } },
    bootId,
  );
  try {
    return await operation(conversationId);
  } finally {
    await update(loc, { kind: "release", conversationId, epoch: 0 }, bootId);
  }
}

export async function forceUnlockWorktree(
  project: string,
  name: string,
  force: boolean,
): Promise<string[]> {
  if (!isValidWorktreeName(name))
    throw new Error(`Invalid worktree name: ${name}`);
  const { root, directory } = roots(project);
  const cwd = path.join(root, ".codecast", "worktrees", name);
  if (!fs.existsSync(directory) || !fs.existsSync(path.dirname(cwd)))
    return [`Worktree ${name} has no lock`];
  const key = canonicalName(cwd, directory);
  const loc = {
    root,
    directory,
    cwd,
    key,
    file: worktreeLockPath(directory, key),
    name,
  };
  const inspect = () => {
    let row: WorktreeLock | undefined;
    try {
      row = readWorktreeLock(loc.file);
    } catch (error) {
      if (force) {
        unlock(loc);
        removeWorktreeLock(loc.file);
      }
      return [String(error)];
    }
    if (!row) return [`Worktree ${name} has no lock`];
    const lines = [
      `Worktree ${name} is held by ${row.conversationId} on ${row.deviceId}`,
    ];
    for (const entry of row.epochs) {
      if (entry.pid !== undefined)
        lines.push(
          `PID ${entry.pid}: ${row.deviceId !== deviceId() ? "unknown" : epochAlive(row, entry) ? "alive" : "dead"}`,
        );
    }
    if (force) {
      unlock(loc);
      writeWorktreeLock(loc.file, row, undefined, row.bootId);
    }
    return lines;
  };
  return force ? withWorktreeLock(loc.file, name, inspect) : inspect();
}

export async function resolveOwnedWorktree(
  request: Pick<EnsureBindingRequest, "target">,
  log: (message: string) => void = () => {},
): Promise<ResolvedOwnedWorktree> {
  const { projectPath, isolation, conversationId, epoch } = request.target;
  if (!isolation?.isolated && !isolation?.worktreeName)
    return { cwd: projectPath };
  const name =
    isolation.worktreeName?.trim() || defaultOwnedWorktreeName(conversationId);
  if (!isValidWorktreeName(name))
    throw new Error(`Invalid worktree name: ${name}`);
  const loc = location(projectPath, name);
  await reconcileDirectory(loc.root, loc.directory);
  const bootId = defaultBootId;
  const claimed = await update(
    loc,
    { kind: "claim", conversationId, epoch },
    bootId,
  );
  try {
    let branch: string;
    if (claimed?.phase === "creating") {
      if (fs.existsSync(path.join(loc.root, ".codecast/workspace.toml"))) {
        const ws = await import("../workspace/index.js");
        const acquired = await ws.acquireWorkspace(loc.root, name, {
          worktreeHolder: conversationId,
        });
        if (acquired.workspace.state !== "ready") {
          const failures = acquired.workspace.contract?.checks
            .filter((check) => !check.ok)
            .map(
              (check) =>
                `${check.name}${check.reason ? `: ${check.reason}` : ""}`,
            )
            .join("; ");
          throw new Error(failures || `Workspace ${name} is not ready`);
        }
        branch = ws.toWorktreeResult(acquired.workspace).worktreeBranch;
      } else {
        git(loc.root, "worktree", "prune");
        const result = createWorktreeLegacy(loc.root, name, log);
        if ("error" in result) throw new Error(result.error);
        branch = result.worktreeBranch;
      }
      await update(loc, { kind: "created", conversationId, epoch }, bootId);
    } else {
      branch = git(loc.cwd, "rev-parse", "--abbrev-ref", "HEAD");
    }
    const byEpoch =
      claimedPaths.get(conversationId) ?? new Map<number, Location>();
    byEpoch.set(epoch, loc);
    claimedPaths.set(conversationId, byEpoch);
    return { cwd: loc.cwd, worktree: { name, branch, path: loc.cwd } };
  } catch (error) {
    if (claimed?.phase === "creating" && fs.existsSync(loc.cwd))
      fs.rmSync(loc.cwd, { recursive: true, force: true });
    await update(loc, { kind: "create_failed", conversationId, epoch }, bootId);
    throw error;
  }
}

export async function resolveOwnedWorkingDirectory(
  request: Pick<EnsureBindingRequest, "target">,
  log: (message: string) => void = () => {},
): Promise<string> {
  return (await resolveOwnedWorktree(request, log)).cwd;
}
