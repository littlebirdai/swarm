import {
  epochId,
  sameEpoch,
  type CacheEpoch,
  type SqliteOwnerInitMessage,
  type SqliteWorkerAnnouncement,
  type WorkerHandle,
  type WorkerSpawner,
} from "./protocol";
import { WorkerRpcError } from "./rpc-channel";

export function openWorkerSession(
  spawn: WorkerSpawner,
  init: SqliteOwnerInitMessage,
  signal: AbortSignal,
  onMessage: (data: unknown) => void,
  onCrash: (message: string) => void,
) {
  const { epoch } = init;
  const opened = Promise.withResolvers<string>();
  const closed = Promise.withResolvers<void>();
  let worker: WorkerHandle | undefined;
  let workerId: string | undefined;
  const terminate = () => {
    signal.removeEventListener("abort", abort);
    const handle = worker;
    worker = undefined;
    try {
      handle?.terminate();
    } catch {}
    closed.resolve();
  };
  const abort = () => {
    terminate();
    opened.reject(signal.reason);
  };

  try {
    signal.throwIfAborted();
    worker = spawn(
      epoch,
      (data) => {
        if (!worker || !data || typeof data !== "object") return;
        const msg = data as SqliteWorkerAnnouncement;
        if (!workerId) {
          if (
            msg.type === "worker-ready" &&
            sameEpoch(msg.epoch, epoch) &&
            msg.epochId === epochId(epoch)
          ) {
            workerId = msg.workerId;
            opened.resolve(workerId);
          } else if (msg.type === "quota-exceeded") {
            opened.reject(
              new WorkerRpcError("quota-exceeded", "SQLite quota exceeded"),
            );
          } else if (
            msg.epochId === epochId(epoch) &&
            msg.type === "worker-opfs-missing"
          ) {
            opened.reject(new WorkerRpcError("opfs-missing", msg.error));
          } else if (
            msg.epochId === epochId(epoch) &&
            msg.type === "worker-epoch-failed"
          ) {
            opened.reject(new WorkerRpcError(msg.code, msg.reason));
          } else if (
            msg.epochId === epochId(epoch) &&
            msg.type === "worker-closing"
          ) {
            opened.reject(
              new WorkerRpcError("closed", "Worker closed during open"),
            );
          }
          return;
        }
        if (msg.workerId !== workerId || msg.epochId !== epochId(epoch)) return;
        if (msg.type === "worker-closing" || msg.type === "worker-epoch-failed")
          terminate();
        onMessage(data);
      },
      (error) => {
        if (!worker) return;
        if (workerId) {
          terminate();
          onCrash(error);
        } else opened.reject(new WorkerRpcError("closed", error));
      },
    );
    signal.addEventListener("abort", abort, { once: true });
    worker.postMessage(init);
  } catch (error) {
    opened.reject(error);
  }

  return opened.promise
    .catch((error: unknown) => {
      terminate();
      throw error;
    })
    .then((id) => ({
      workerId: id,
      alive: () => Boolean(worker),
      handle: {
        postMessage(data: unknown) {
          if (!worker)
            throw new WorkerRpcError("closed", "SQLite worker closed");
          worker.postMessage(data);
        },
        terminate,
      },
      publish() {
        worker?.postMessage({ type: "publish" });
      },
      terminate,
      async close() {
        worker?.postMessage({ type: "close" });
        await closed.promise;
        terminate();
      },
    }));
}
