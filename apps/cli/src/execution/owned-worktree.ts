import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isValidWorktreeName } from "@codecast/agent-clients/executionBinding";
import { deviceId } from "../remote/device.js";
import {
  killOwnedGroup,
  processIdentity,
} from "@codecast/provider-adapter/process-identity";
import {
  canonicalName,
  epochAlive,
  stateOf,
  transitionWorktree,
  type Location,
  type WorktreeEvent,
  git,
  gitWorktreePath,
  WorktreeWaitError,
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

const reconciliations = new Map<string, Promise<void>>();
const recoveryTasks = new Set<Promise<void>>();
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

function unlock(loc: Location): void {
  if (!loc.root) return;
  const entry = gitWorktreePath(loc.root, loc.directory, loc.key);
  if (entry?.locked) git(loc.root, "worktree", "unlock", entry.cwd);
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
    let old: WorktreeLock | undefined;
    try {
      old = readWorktreeLock(loc.file);
    } catch (error) {
      if (event.kind !== "force" || event.expected !== "corrupt") throw error;
      transitionWorktree({ kind: "free" }, event, loc, bootId);
      unlock(loc);
      removeWorktreeLock(loc.file);
      return;
    }
    if (
      "expected" in event &&
      (event.expected === "corrupt" ||
        old?.bootId !== event.expected.bootId ||
        old.generation !== event.expected.generation)
    )
      return old;
    if (
      (event.kind === "release" || event.kind === "retire") &&
      old?.conversationId === event.conversationId &&
      old.epochs.some(
        (entry) => entry.epoch === event.epoch && epochAlive(old, entry),
      )
    )
      throw new WorktreeWaitError(
        `Worktree ${loc.name}: previous run still stopping`,
      );
    const next = transitionWorktree(
      stateOf(loc, old, bootId),
      event,
      loc,
      bootId,
    );
    if (next === old) return next;
    if (old && (!next || (next.phase !== "held" && old.phase === "held")))
      unlock(loc);
    if (event.kind === "discard" && event.removePartial && loc.root)
      fs.rmSync(loc.cwd, { recursive: true, force: true });
    const expectedBoot =
      "expected" in event || event.kind === "cli_done"
        ? (old?.bootId ?? bootId)
        : bootId;
    if (!writeWorktreeLock(loc.file, old, next, expectedBoot))
      throw new WorktreeWaitError(
        `Worktree ${loc.name} changed during ${event.kind}`,
      );
    if (
      next?.phase === "held" &&
      event.kind !== "adopt" &&
      fs.existsSync(loc.cwd)
    )
      mark(loc, next);
    return next;
  });
}

async function finishRetirement(loc: Location, row: WorktreeLock) {
  const { releaseSessionWorktree } = await import("../worktreeGc.js");
  const cwd = loc.root
    ? (gitWorktreePath(loc.root, loc.directory, loc.key)?.cwd ?? loc.cwd)
    : loc.cwd;
  const verdict = await releaseSessionWorktree(
    cwd,
    undefined,
    undefined,
    undefined,
    row.conversationId,
  );
  if (
    (verdict.action === "kept" &&
      !/^(?:uncommitted changes|changes since the laptop seed|\d+ commit\(s\) not on origin)$/u.test(
        verdict.reason,
      )) ||
    (verdict.action === "skipped" && verdict.reason !== "already gone")
  )
    throw new WorktreeWaitError(verdict.reason);
  await update(loc, { kind: "discard", expected: row }, defaultBootId);
  return verdict;
}

export async function retireOwnedWorktree(input: {
  projectPath: string;
  conversationId: string;
  epoch: number;
  worktreeName: string;
}) {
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
  if (!next || row?.phase !== "retiring")
    throw new WorktreeWaitError("Retirement lock changed");
  return finishRetirement(loc, row);
}

export async function releaseOwnedWorktreeOccupancy(
  conversationId: string,
  epoch: number,
): Promise<void> {
  const byEpoch = claimedPaths.get(conversationId);
  const loc = byEpoch?.get(epoch);
  if (!loc) return;
  await update(loc, { kind: "release", conversationId, epoch }, defaultBootId);
  byEpoch!.delete(epoch);
  if (!byEpoch!.size) claimedPaths.delete(conversationId);
}

export function ownedWorktreeCwd(conversationId: string): string | undefined {
  return [...(claimedPaths.get(conversationId)?.values() ?? [])]
    .filter(({ root }) => root)
    .at(-1)?.cwd;
}

function processLocation(conversationId: string): Location | undefined {
  const directory = processLockDirectory;
  if (!directory) return;
  const key = path.join(
    directory,
    Buffer.from(conversationId).toString("base64url"),
  );
  return {
    directory,
    name: conversationId,
    key,
    file: worktreeLockPath(directory, key),
    cwd: key,
  };
}

function rememberClaim(
  conversationId: string,
  epoch: number,
  loc: Location,
): void {
  const byEpoch =
    claimedPaths.get(conversationId) ?? new Map<number, Location>();
  byEpoch.set(epoch, loc);
  claimedPaths.set(conversationId, byEpoch);
}

export async function prepareOwnedProcess(
  conversationId: string,
  epoch: number,
): Promise<void> {
  const claim = claimedPaths.get(conversationId)?.get(epoch);
  const current = claim && readWorktreeLock(claim.file);
  const known = current?.epochs.some((entry) => entry.epoch === epoch)
    ? claim
    : undefined;
  if (known && current?.bootId !== defaultBootId)
    throw new WorktreeWaitError(`Worktree ${known.name} is being reconciled`);
  const registry = processLocation(conversationId);
  const loc = known ?? registry;
  if (!loc) return;
  const others = [
    ...(claimedPaths.get(conversationId)?.values() ?? []),
    registry,
  ];
  for (const other of others) {
    if (!other || other.file === loc.file) continue;
    const lock = readWorktreeLock(other.file);
    if (lock?.conversationId === conversationId && lock.epochs.length)
      throw new WorktreeWaitError("previous run still stopping");
  }
  if (!known) {
    await update(loc, { kind: "claim", conversationId, epoch }, defaultBootId);
    rememberClaim(conversationId, epoch, loc);
  }
  const row = readWorktreeLock(loc.file);
  if (row?.epochs.some((entry) => epochAlive(row, entry)))
    throw new WorktreeWaitError(
      `Worktree ${loc.name}: previous run still stopping`,
    );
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
    const changed = await update(
      loc,
      { kind: "discard", expected: row },
      defaultBootId,
    );
    if (changed) return;
    if (row.holder === "conversation") {
      const claims = claimedPaths.get(row.conversationId);
      for (const entry of row.epochs)
        if (claims?.get(entry.epoch)?.file === loc.file)
          claims.delete(entry.epoch);
      if (claims?.size === 0) claimedPaths.delete(row.conversationId);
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
  const report = (error: unknown) => {
    console.error(String(error));
    setTimeout(() => void poll().catch(report), 30_000).unref();
  };
  setTimeout(() => void poll().catch(report), 30_000).unref();
}

async function settleOldLock(loc: Location, row: WorktreeLock): Promise<void> {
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
    await onStuckProcess(
      row.conversationId,
      live[0]!.epoch,
      live[0]!.pid!,
      loc.root ? loc.name : undefined,
    );
  }
  if (row.phase === "retiring" && !live.length) {
    await finishRetirement(loc, row);
    return;
  }
  if (live.length) {
    const adopted = await update(
      loc,
      { kind: "adopt", expected: row, live },
      defaultBootId,
    );
    if (
      adopted?.bootId !== defaultBootId ||
      adopted.generation !== row.generation
    )
      return;
    if (row.holder === "conversation")
      for (const entry of live)
        rememberClaim(row.conversationId, entry.epoch, loc);
    observeReconciledLock(loc, {
      ...adopted,
      generation: adopted.generation + 1,
    });
    return;
  }
  await update(
    loc,
    {
      kind: "discard",
      expected: row,
      ...(row.phase === "creating" ? { removePartial: true } : {}),
    },
    defaultBootId,
  );
}

async function retryReconciliation(
  loc: Location,
  bootId: string,
  delay = 250,
  reported?: WorktreeLock,
): Promise<void> {
  if (defaultBootId !== bootId) return;
  let row: WorktreeLock | undefined;
  try {
    row = readWorktreeLock(loc.file);
    if (row && row.deviceId === deviceId() && row.bootId !== bootId) {
      const target = loc.root
        ? {
            ...loc,
            cwd:
              gitWorktreePath(loc.root, loc.directory, loc.key)?.cwd ?? loc.cwd,
          }
        : loc;
      await settleOldLock(target, row);
    }
    if (reported && !readWorktreeLock(loc.file)) {
      const entry = reported.epochs.find(({ pid }) => pid !== undefined);
      if (entry?.pid !== undefined)
        await onStuckProcess(
          reported.conversationId,
          entry.epoch,
          entry.pid,
          loc.root ? loc.name : undefined,
          true,
        );
    }
  } catch (error) {
    console.error(String(error));
    if (row?.holder === "conversation")
      for (const entry of row.epochs)
        rememberClaim(row.conversationId, entry.epoch, loc);
    const entry = row?.epochs.find(({ pid }) => pid !== undefined);
    if (
      !reported &&
      row?.holder === "conversation" &&
      entry?.pid !== undefined
    ) {
      reported = row;
      await onStuckProcess(
        row.conversationId,
        entry.epoch,
        entry.pid,
        loc.root ? loc.name : undefined,
      ).catch((failure) => console.error(String(failure)));
    }
    setTimeout(
      () =>
        void retryReconciliation(
          loc,
          bootId,
          Math.min(delay * 2, 30_000),
          reported,
        ),
      delay,
    ).unref();
  }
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
      recoveryTasks.add(retryReconciliation(loc, defaultBootId));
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
  await Promise.all(recoveryTasks);
  return true;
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
    await update(
      loc,
      { kind: "cli_done", conversationId, epoch: 0, pidStart },
      bootId,
    );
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
  let row: WorktreeLock | undefined;
  try {
    row = readWorktreeLock(loc.file);
  } catch (error) {
    if (force)
      await update(loc, { kind: "force", expected: "corrupt" }, defaultBootId);
    return [String(error)];
  }
  if (!row) return [`Worktree ${name} has no lock`];
  const lines = [
    `Worktree ${name} is held by ${row.conversationId} on ${row.deviceId}`,
  ];
  for (const entry of row.epochs)
    if (entry.pid !== undefined)
      lines.push(
        `PID ${entry.pid}: ${row.deviceId !== deviceId() ? "unknown" : epochAlive(row, entry) ? "alive" : "dead"}`,
      );
  if (force) await update(loc, { kind: "force", expected: row }, defaultBootId);
  return lines;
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
      git(loc.root, "worktree", "prune", "--expire", "now");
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
        const result = createWorktreeLegacy(loc.root, name, log);
        if ("error" in result) throw new Error(result.error);
        branch = result.worktreeBranch;
      }
      await update(loc, { kind: "created", conversationId, epoch }, bootId);
    } else {
      branch = git(loc.cwd, "rev-parse", "--abbrev-ref", "HEAD");
    }
    rememberClaim(conversationId, epoch, loc);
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

export async function stopUntrackedOwnedEpoch(
  request: EnsureBindingRequest,
): Promise<boolean> {
  if (!processLockDirectory) return false;
  const { conversationId, epoch, projectPath, isolation } = request.target;
  const process = processLocation(conversationId)!;
  const worktree =
    isolation?.isolated || isolation?.worktreeName
      ? location(projectPath, isolation.worktreeName ?? `cc-${conversationId}`)
      : undefined;
  const locations = worktree ? [process, worktree] : [process];
  for (const loc of locations) {
    const row = readWorktreeLock(loc.file);
    if (!row && fs.existsSync(loc.file)) return false;
    if (
      !row ||
      row.conversationId !== conversationId ||
      row.holder !== "conversation"
    )
      continue;
    const entry = row.epochs.find(
      (entry) => entry.epoch === epoch && epochAlive(row, entry),
    );
    if (!entry) continue;
    for (const delay of [1_000, 5_000, 30_000]) {
      if (!epochAlive(row, entry)) break;
      killOwnedGroup(entry.pid!, entry.pidStart!);
      const deadline = performance.now() + delay;
      while (epochAlive(row, entry) && performance.now() < deadline)
        await Bun.sleep(50);
    }
    if (epochAlive(row, entry)) return false;
    await update(
      loc,
      { kind: "release", conversationId, epoch },
      defaultBootId,
    );
  }
  return true;
}
