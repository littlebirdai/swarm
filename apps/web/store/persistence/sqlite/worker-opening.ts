import { acquireCacheLock, within, type LockLease } from "./cache-locks";
import { OwnershipError, readEpoch } from "./epoch-ownership";
import {
  epochId,
  epochLockName,
  sameEpoch,
  type CacheEpoch,
  type EpochStore,
  type LockAdapter,
  type SqliteWorkerAnnouncement,
  type WorkerSpawner,
} from "./protocol";
import { WorkerRpcError } from "./rpc-channel";
import { openWorkerSession } from "./worker-session";

type WorkerRole = "owner" | "peer";

export function openEpochWorker(deps: {
  epoch: CacheEpoch;
  epochStore: EpochStore;
  locks: LockAdapter | null;
  signal: AbortSignal;
  timeoutMs: number;
  spawn: WorkerSpawner;
  confirm(): Promise<void>;
  listen(receive: (data: unknown) => void): void;
  discover(): void;
  discoverable(): boolean;
  onMessage(data: unknown, role: WorkerRole): void;
  onCrash(): void;
  onLease(lease: LockLease): void;
  onSession(session: Awaited<ReturnType<typeof openWorkerSession>>): void;
  onReady(role: WorkerRole, workerId: string): void;
  onFailure(error: unknown): void;
}) {
  const { epoch, epochStore, locks, signal, timeoutMs } = deps;
  const found = Promise.withResolvers<void>();
  let ownsLock = false;
  let confirming: string | null = null;
  const fence = () => {
    signal.throwIfAborted();
    if (!sameEpoch(readEpoch(epochStore), epoch))
      throw new OwnershipError("restart");
    signal.throwIfAborted();
  };
  const failed = (error: unknown) => {
    if (!signal.aborted) deps.onFailure(error);
  };
  try {
    fence();
    deps.listen((data) => {
      deps.onMessage(data, "peer");
      if (data && typeof data === "object" && confirming) {
        const message = data as SqliteWorkerAnnouncement;
        if (
          message.epochId === epochId(epoch) &&
          message.workerId === confirming &&
          (message.type === "worker-closing" ||
            message.type === "worker-epoch-failed")
        ) {
          failed(
            new WorkerRpcError(
              "closed",
              "SQLite peer stopped during owner verification",
            ),
          );
          return;
        }
      }
      if (
        !data ||
        typeof data !== "object" ||
        signal.aborted ||
        ownsLock ||
        confirming ||
        !deps.discoverable()
      )
        return;
      const message = data as SqliteWorkerAnnouncement;
      if (
        message.type !== "worker-ready" ||
        typeof message.workerId !== "string" ||
        message.epochId !== epochId(epoch) ||
        !sameEpoch(message.epoch, epoch)
      )
        return;
      confirming = message.workerId;
      found.resolve();
      void deps
        .confirm()
        .then(
          () => {
            if (!signal.aborted && !ownsLock)
              deps.onReady("peer", message.workerId);
          },
          (error: unknown) => {
            if (!ownsLock) failed(error);
          },
        )
        .finally(() => {
          confirming = null;
        });
    });
    deps.discover();
  } catch (error) {
    failed(error);
    return;
  }

  if (locks) {
    void acquireCacheLock(locks, epochLockName(epoch), signal)
      .then(async (lease) => {
        if (signal.aborted) {
          lease.release();
          return;
        }
        ownsLock = true;
        deps.onLease(lease);
        fence();
        const worker = await within(
          signal,
          timeoutMs,
          new WorkerRpcError("timeout", "SQLite worker open timed out"),
          (opening) =>
            openWorkerSession(
              deps.spawn,
              { type: "init", epoch, unpublished: true },
              opening,
              (data) => deps.onMessage(data, "owner"),
              deps.onCrash,
            ),
        );
        if (signal.aborted) {
          worker.terminate();
          return;
        }
        deps.onSession(worker);
        found.resolve();
        await deps.confirm();
        fence();
        if (!worker.alive()) throw new OwnershipError("restart");
        worker.publish();
        deps.onReady("owner", worker.workerId);
      })
      .catch(failed);
  }
  void within(
    signal,
    timeoutMs,
    new WorkerRpcError("timeout", "SQLite worker discovery timed out"),
    () => found.promise,
  ).catch(failed);
}
