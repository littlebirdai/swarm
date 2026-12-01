import {
  acquireCacheLock,
  COPY_TIMEOUT_MS,
  FALLBACK_TIMEOUT_MS,
  QUIESCE_TIMEOUT_MS,
  within,
  type LockLease,
} from "./cache-locks";
import {
  freshEpoch,
  OwnershipError,
  publishEpoch,
  readEpoch,
  readToken,
  type OwnerRecord,
  sameOwner,
} from "./epoch-ownership";
import {
  epochId,
  epochLockName,
  sameEpoch,
  parseEpochDirectoryName,
  type CacheEpoch,
  type ResetPreparation,
} from "./protocol";
import { WorkerRpcError } from "./rpc-channel";
import type {
  OwnershipDeps,
  createOwnershipOperations,
} from "./ownership-operations";

class CopyTimeout extends Error {}

type PreparedWorker = Awaited<
  ReturnType<typeof import("./worker-session").openWorkerSession>
>;
export type RotationDeps = OwnershipDeps & {
  quiesce(source: CacheEpoch): void;
  prepare(
    target: CacheEpoch,
    published: CacheEpoch,
    source: CacheEpoch | undefined,
    signal: AbortSignal,
    reset?: ResetPreparation,
  ): Promise<PreparedWorker>;
  quiesceTimeoutMs?: number;
  copyTimeoutMs?: number;
};

export async function prepareRotation(
  deps: RotationDeps,
  operations: ReturnType<typeof createOwnershipOperations>,
  source: CacheEpoch | null,
  owner: Pick<CacheEpoch, "principal" | "accountEpoch">,
  signal: AbortSignal,
  options: {
    empty?: boolean;
    recovery?: { stored: CacheEpoch | null };
    reset?: ResetPreparation;
    canPublish?(): boolean;
    onQuiesced?(): void;
  },
): Promise<{ epoch: CacheEpoch; worker: PreparedWorker; lease: LockLease }> {
  const { locks, directories, epochStore, schemaVersion, auth, now } = deps;
  if (!locks || !directories) throw new OwnershipError("opfs");
  const before = readEpoch(epochStore);
  if (before && before.schemaVersion > schemaVersion)
    throw new OwnershipError("schemaNewer");
  if (
    options.recovery
      ? !sameEpoch(before, options.recovery.stored)
      : before && !sameEpoch(before, source)
  )
    throw new OwnershipError("restart");
  if (!sameOwner(await operations.readOwner(signal), owner))
    throw new OwnershipError("restart");
  const fresh = await within(
    signal,
    deps.copyTimeoutMs ?? COPY_TIMEOUT_MS,
    new OwnershipError("opfs"),
    () =>
      freshEpoch(directories, source ?? before, schemaVersion, owner, now()),
  );
  const target =
    source && !options.empty && !options.reset
      ? { ...fresh, copyLineage: source.copyLineage }
      : fresh;
  const closeOnPublish = Boolean(options.reset || options.recovery);
  signal.throwIfAborted();
  if (source) deps.quiesce(source);
  const deadline = {
    ms: deps.quiesceTimeoutMs ?? QUIESCE_TIMEOUT_MS,
    error: new OwnershipError("ownerBusy"),
  };
  const oldLease = source
    ? await acquireCacheLock(locks, epochLockName(source), signal, { deadline })
    : null;
  let lease: LockLease | undefined;
  let worker: PreparedWorker | undefined;
  let published = false;
  try {
    options.onQuiesced?.();
    signal.throwIfAborted();
    lease = await acquireCacheLock(locks, epochLockName(target), signal, {
      deadline,
    });
    worker = await within(
      signal,
      deps.copyTimeoutMs ?? COPY_TIMEOUT_MS,
      new CopyTimeout("SQLite copy timed out"),
      async (attempt) => {
        const prepared = await deps.prepare(
          target,
          source ?? before ?? target,
          options.empty ? undefined : (source ?? undefined),
          attempt,
          options.reset,
        );
        worker = prepared;
        try {
          attempt.throwIfAborted();
          if (closeOnPublish) await prepared.close();
          attempt.throwIfAborted();
          return prepared;
        } catch (error) {
          prepared.terminate();
          throw error;
        }
      },
    );
    const currentOwner = await operations.readOwner(signal);
    if (!sameOwner(currentOwner, owner)) throw new OwnershipError("restart");
    publishEpoch(epochStore, before, target, signal, () => {
      readToken(auth, target.principal);
      if (!closeOnPublish && !worker?.alive())
        throw new Error("Prepared SQLite worker stopped before publish");
      const stored = readEpoch(epochStore);
      if (stored && stored.schemaVersion > schemaVersion)
        throw new OwnershipError("schemaNewer");
      if (!sameEpoch(stored, before)) throw new OwnershipError("restart");
      if (options.canPublish && !options.canPublish())
        throw new OwnershipError("restart");
    });
    published = true;
    return { epoch: target, worker, lease };
  } finally {
    if (!published) {
      worker?.terminate();
      if (lease) await directories.remove(target).catch(() => {});
    }
    if (!published || closeOnPublish) lease?.release();
    oldLease?.release();
  }
}

export type CacheControlMessage =
  | {
      type: "quiesce" | "quiesced" | "opfsQuota" | "ownerReady";
      epochId: string;
      from: string;
    }
  | {
      type: "cacheCleared";
      accountEpoch: number;
      principal: string;
      from: string;
    };

export function waitForRotationFallback(
  signal: AbortSignal,
  timeoutMs = FALLBACK_TIMEOUT_MS,
) {
  return within(
    signal,
    timeoutMs,
    new OwnershipError("opfs"),
    () => new Promise<never>(() => {}),
  );
}

export const CACHE_CONTROL_CHANNEL = "codecast-cache-control:v1";

export const quotaMessage = (
  epoch: CacheEpoch,
  from: string,
): CacheControlMessage => ({
  type: "opfsQuota",
  epochId: epochId(epoch),
  from,
});

export function rotateEpoch(
  deps: RotationDeps,
  operations: ReturnType<typeof createOwnershipOperations>,
  source: CacheEpoch,
  signal: AbortSignal,
  hooks: {
    onLock(): void;
    onQuiesced(): void;
    onCopyFail(): number;
    canPrepareEmpty?(): boolean;
  },
) {
  return operations.underLock(signal, async (attempt) => {
    readToken(deps.auth, source.principal);
    hooks.onLock();
    let empty = false;
    for (;;) {
      try {
        return await prepareRotation(
          deps,
          operations,
          source,
          source,
          attempt,
          {
            empty,
            canPublish: empty ? hooks.canPrepareEmpty : undefined,
            onQuiesced: hooks.onQuiesced,
          },
        );
      } catch (error) {
        attempt.throwIfAborted();
        if (error instanceof OwnershipError) {
          if (error.reason === "ownerBusy") hooks.onCopyFail();
          throw error;
        }
        if (error instanceof WorkerRpcError && error.code === "quota-exceeded")
          throw error;
        if (hooks.onCopyFail() >= 3) throw new OwnershipError("rotationLimit");
        if (!unreadableCopy(error)) continue;
        if (empty) throw new OwnershipError("opfs");
        if (!hooks.canPrepareEmpty?.()) return null;
        empty = true;
      }
    }
  });
}

function unreadableCopy(error: unknown) {
  return (
    error instanceof WorkerRpcError &&
    (error.code === "opfs-missing" ||
      error.code === "version-mismatch" ||
      error.code === "copy-unreadable" ||
      /SQLITE_CORRUPT|SQLITE_NOTADB|database disk image is malformed|file is not a database/i.test(
        error.message,
      ))
  );
}

export async function recoverEpoch(
  deps: RotationDeps,
  operations: ReturnType<typeof createOwnershipOperations>,
  owner: OwnerRecord,
  stored: CacheEpoch | null,
  signal: AbortSignal,
  previous: {
    accountEpoch: number;
    generation: number;
    copyLineage: number;
  } | null,
  panel: boolean,
  onQuota: (source: CacheEpoch) => void,
) {
  const directories = deps.directories;
  if (!directories) return null;
  const names = await within(
    signal,
    deps.copyTimeoutMs ?? COPY_TIMEOUT_MS,
    new OwnershipError("opfs"),
    async () => {
      try {
        return await directories.list();
      } catch {
        throw new OwnershipError("opfs");
      }
    },
  );
  const candidates = names
    .map(parseEpochDirectoryName)
    .filter(
      (entry) =>
        entry?.schemaVersion === deps.schemaVersion &&
        entry.accountEpoch === owner.accountEpoch,
    )
    .sort((a, b) => b!.generation - a!.generation);
  for (const entry of candidates) {
    if (!entry) continue;
    if (panel) throw new OwnershipError("panelNoOwner");
    const copyLineage =
      previous?.accountEpoch === owner.accountEpoch &&
      previous.generation === entry.generation
        ? previous.copyLineage
        : entry.generation;
    const source = { ...owner, ...entry, copyLineage, updatedAt: deps.now() };
    try {
      return (
        await prepareRotation(deps, operations, source, owner, signal, {
          recovery: { stored },
        })
      ).epoch;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof WorkerRpcError && error.code === "quota-exceeded") {
        onQuota(source);
        throw new OwnershipError("opfsQuota", { cause: error });
      }
      if (!unreadableCopy(error)) throw error;
    }
  }
  return null;
}
