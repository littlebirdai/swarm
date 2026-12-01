import {
  acquireCacheLock,
  COPY_TIMEOUT_MS,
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
  sameOwner,
} from "./epoch-ownership";
import {
  epochId,
  epochLockName,
  sameEpoch,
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
  source: CacheEpoch,
  owner: Pick<CacheEpoch, "principal" | "accountEpoch">,
  signal: AbortSignal,
  options: {
    empty?: boolean;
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
  if (before && !sameEpoch(before, source)) throw new OwnershipError("restart");
  const fresh = await within(
    signal,
    deps.copyTimeoutMs ?? COPY_TIMEOUT_MS,
    new OwnershipError("opfs"),
    () => freshEpoch(directories, source, schemaVersion, owner, now()),
  );
  const target = options.empty
    ? fresh
    : { ...fresh, copyLineage: source.copyLineage };
  signal.throwIfAborted();
  deps.quiesce(source);
  const deadline = {
    ms: deps.quiesceTimeoutMs ?? QUIESCE_TIMEOUT_MS,
    error: new OwnershipError("ownerBusy"),
  };
  const oldLease = await acquireCacheLock(
    locks,
    epochLockName(source),
    signal,
    { deadline },
  );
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
          source,
          options.empty ? undefined : source,
          attempt,
          options.reset,
        );
        worker = prepared;
        try {
          attempt.throwIfAborted();
          if (options.reset) await prepared.close();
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
      if (!options.reset && !worker?.alive())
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
    if (!published || options.reset) lease?.release();
    oldLease.release();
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
        if (error instanceof CopyTimeout) continue;
        if (empty) throw new OwnershipError("opfs");
        if (!hooks.canPrepareEmpty?.()) return null;
        empty = true;
      }
    }
  });
}
