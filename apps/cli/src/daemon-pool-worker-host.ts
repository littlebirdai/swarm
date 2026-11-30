import {
  startWorkerPool,
  WorkerPoolClientError,
  type PoolJob,
  type WorkerPoolConfig,
  type WorkerPoolFacade,
  type WorkerThreadCallbacks,
  type WorkerThreadHandle,
} from "@codecast/edge-supervisor/worker-pool";
import { sawSuspend } from "./suspendClock.js";
import { WorkerOperationError, WorkerUnavailable } from "./workers/host.js";
import type { WorkerKind } from "./workers/operations.js";
import { MAX_DEADLINE_MS } from "./workers/protocol.js";

type WorkerOutboundMessage =
  | { readonly type: "ready" }
  | { readonly type: "heartbeat" }
  | { readonly type: "result"; readonly id: string; readonly result: unknown }
  | { readonly type: "error"; readonly id: string; readonly error: string };

export type WorkerPoolHostOptions = {
  readonly config?: Partial<WorkerPoolConfig>;
};

export interface WorkerRequestHost {
  readonly kind: WorkerKind;
  readonly isThreadPool?: boolean;
  readonly state: {
    readonly kind: WorkerKind;
    readonly pid: number | null;
    readonly generation: number;
    readonly pending: number;
    readonly disabled: boolean;
    readonly closed: boolean;
    readonly retryAt: number;
  };
  request(
    operation:
      | "ping"
      | "read"
      | "scan"
      | "ingest"
      | "ingestDirect"
      | "prepare"
      | "prepareBatch"
      | "messagesSdk"
      | "payloadCodec",
    payload: unknown,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<unknown>;
  close(): void;
}

function mapPoolError(error: unknown): Error {
  if (error instanceof WorkerPoolClientError) {
    if (error.reason === "cancelled" || error.reason === "operation_failed") {
      return new WorkerOperationError(error.message);
    }
    return new WorkerUnavailable(error.message);
  }
  if (error instanceof Error && error.name === "AbortError") {
    return new WorkerOperationError("cancelled");
  }
  return error instanceof Error
    ? new WorkerUnavailable(error.message)
    : new WorkerUnavailable("worker unavailable");
}

function pinnedGenerationFor(
  operation: string,
  payload: unknown,
  currentGeneration: number,
): number | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const action = (payload as { action?: unknown }).action;
  if (
    (operation === "scan" ||
      operation === "ingest" ||
      operation === "prepare" ||
      operation === "messagesSdk" ||
      operation === "payloadCodec") &&
    typeof action === "string" &&
    action !== "open"
  ) {
    return currentGeneration > 0 ? currentGeneration : undefined;
  }
  return undefined;
}

export class SharedWorkerThreadPool {
  private closed = false;
  private currentGeneration = 0;
  private pendingCount = 0;
  private wall = Date.now();
  private mono = performance.now();
  private wakeUntil = -1;

  private constructor(private readonly facade: WorkerPoolFacade) {}

  static async start(
    options: WorkerPoolHostOptions = {},
  ): Promise<SharedWorkerThreadPool> {
    let instance: SharedWorkerThreadPool | undefined;
    const isWaking = () => {
      if (!instance) return false;
      const wall = Date.now();
      const mono = performance.now();
      if (sawSuspend(wall - instance.wall, mono - instance.mono)) {
        instance.wakeUntil = mono + 1000;
      }
      instance.wall = wall;
      instance.mono = mono;
      return mono <= instance.wakeUntil;
    };
    const facade = await startWorkerPool({
      config: {
        poolSize: 1,
        maxInflightPerWorker: 8,
        maxQueue: 64,
        ...options.config,
      },
      isWaking,
      spawn: (
        _slot: number,
        generation: number,
        callbacks: WorkerThreadCallbacks,
      ): WorkerThreadHandle => {
        if (instance) instance.currentGeneration = generation;
        const worker = new Worker(
          new URL("./daemon-pool.worker.js", import.meta.url).href,
          { smol: true },
        );
        worker.unref?.();
        worker.onmessage = (event: MessageEvent<WorkerOutboundMessage>) => {
          const message = event.data;
          if (!message || typeof message !== "object") return;
          if (message.type === "ready") {
            callbacks.onReady();
          } else if (message.type === "heartbeat") {
            callbacks.onHeartbeat();
          } else if (message.type === "result") {
            callbacks.onResult(message.id, message.result);
          } else if (message.type === "error") {
            callbacks.onError(message.id, message.error);
          }
        };
        worker.addEventListener("error", (event: ErrorEvent) => {
          callbacks.onCrash(event.message || "worker thread error");
        });
        worker.addEventListener("close", () => {
          callbacks.onCrash("worker thread closed");
        });
        return {
          send: (job: PoolJob) => {
            worker.postMessage({
              type: "request",
              id: job.id,
              operation: job.operation,
              payload: job.payload,
            });
          },
          cancel: (jobId: string) => {
            worker.postMessage({ type: "cancel", id: jobId });
          },
          terminate: () => {
            worker.terminate();
          },
        };
      },
    });
    instance = new SharedWorkerThreadPool(facade);
    return instance;
  }

  createKindHost(kind: WorkerKind): WorkerRequestHost {
    const pool = this;
    return {
      kind,
      isThreadPool: true,
      get state() {
        return {
          kind,
          pid: pool.closed || pool.currentGeneration === 0 ? null : process.pid,
          generation: pool.currentGeneration,
          pending: pool.pendingCount,
          disabled: false,
          closed: pool.closed,
          retryAt: 0,
        };
      },
      request: (operation, payload, opts) =>
        pool.request(kind, operation, payload, opts),
      close: () => {
        pool.close();
      },
    };
  }

  async request(
    kind: WorkerKind,
    operation:
      | "ping"
      | "read"
      | "scan"
      | "ingest"
      | "ingestDirect"
      | "prepare"
      | "prepareBatch"
      | "messagesSdk"
      | "payloadCodec",
    payload: unknown,
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<unknown> {
    const timeoutMs = opts.timeoutMs ?? 5_000;
    if (
      !Number.isInteger(timeoutMs) ||
      timeoutMs <= 0 ||
      timeoutMs > MAX_DEADLINE_MS
    ) {
      throw new WorkerOperationError("invalid worker deadline");
    }
    if (opts.signal?.aborted) {
      throw new WorkerOperationError("cancelled");
    }
    if (this.closed) {
      throw new WorkerUnavailable("worker unavailable");
    }
    const pinnedGeneration = pinnedGenerationFor(
      operation,
      payload,
      this.currentGeneration,
    );
    this.pendingCount++;
    try {
      const outcome = await this.facade.submit(
        {
          kind,
          operation,
          payload,
          timeoutMs,
          pinnedGeneration,
          retryable: false,
          maxAttempts: 1,
        },
        opts.signal,
      );
      this.currentGeneration = outcome.generation;
      return outcome.result;
    } catch (error) {
      throw mapPoolError(error);
    } finally {
      this.pendingCount--;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    void this.facade.close().catch(() => {});
  }
}
