import {
  startWorkerPool,
  DEFAULT_WORKER_POOL_CONFIG,
  WorkerPoolClientError,
  type WorkerPoolConfig,
  type WorkerPoolFacade,
  type WorkerMessage,
  type VersionEvent,
} from "@codecast/edge-supervisor/worker-pool";
import {
  WorkerOperationError,
  WorkerUnavailable,
} from "./workers/worker-errors.js";
import type { ScanPayload } from "./workers/scanTypes.js";
import {
  decodeWorkerBody,
  encodeWorkerBody,
  workerInteger,
  type PoolOperation,
  type WorkerPin,
} from "./workers/pool-wire.js";

export type PoolKind = "scan" | "ingest";
export interface WorkerRequestHost {
  readonly kind: PoolKind;
  readonly state: {
    readonly kind: PoolKind;
    readonly pid: number | null;
    readonly generation: number;
    readonly pending: number;
    readonly disabled: boolean;
    readonly closed: boolean;
    readonly retryAt: number;
  };
  request(
    operation: PoolOperation,
    payload: unknown,
    opts?: {
      timeoutMs?: number;
      signal?: AbortSignal;
      pin?: WorkerPin;
    },
  ): Promise<unknown>;
}

const workers = new Set<() => void>();

export function exitWorkerThreads(): void {
  for (const terminate of workers) terminate();
}

function validMessage(message: WorkerMessage, generation: number): boolean {
  if (!message || typeof message !== "object") return false;
  switch (message.type) {
    case "ready":
      return message.generation === generation;
    case "redactionAck":
      return workerInteger(message.version);
    case "fatal":
      return typeof message.reason === "string";
    case "heartbeat":
      return (
        workerInteger(message.openCursors) &&
        workerInteger(message.retainedBytes)
      );
    case "result":
      return (
        typeof message.id === "string" &&
        workerInteger(message.openCursors) &&
        message.body instanceof SharedArrayBuffer
      );
    case "error":
      return (
        typeof message.id === "string" &&
        workerInteger(message.openCursors) &&
        typeof message.code === "string"
      );
    case "cancelAck":
      return (
        typeof message.id === "string" && workerInteger(message.openCursors)
      );
  }
  return false;
}

export class SharedWorkerThreadPool {
  private generation = 0;
  private running = false;
  private pending = 0;
  private closing?: Promise<void>;
  private constructor(
    private readonly facade: WorkerPoolFacade,
    private readonly config: WorkerPoolConfig,
    private readonly decoded: WeakMap<SharedArrayBuffer, unknown>,
  ) {}

  static async start(
    options: {
      incarnation?: number;
      generationAllocator?: { peek(): number; use(generation: number): void };
      poolVersion?: number;
      lastGoodVersion?: number;
      lastGoodSnapshot?: SharedArrayBuffer;
      onFault?: (reason: string) => void;
      onGenerationEnded?: (incarnation: number, generation: number) => void;
      config?: Partial<WorkerPoolConfig>;
    } = {},
  ): Promise<SharedWorkerThreadPool> {
    let pool: SharedWorkerThreadPool;
    const incarnation = options.incarnation ?? 1;
    const config = { ...DEFAULT_WORKER_POOL_CONFIG, ...options.config };
    const decoded = new WeakMap<SharedArrayBuffer, unknown>();
    const facade = await startWorkerPool({
      ...options,
      config,
      spawn: (_slot, generation, callbacks) => {
        const worker = new Worker(
          new URL("./daemon-pool.worker.js", import.meta.url),
          {
            smol: true,
            argv: [String(generation)],
          },
        ) as Worker & { unref?: () => void };
        pool.generation = generation;
        pool.running = true;
        worker.unref?.();
        const terminate = () => {
          if (!workers.delete(terminate)) return;
          if (pool.generation === generation) pool.running = false;
          options.onGenerationEnded?.(incarnation, generation);
          worker.terminate();
        };
        workers.add(terminate);
        worker.onmessage = ({ data: message }: MessageEvent<WorkerMessage>) => {
          try {
            if (!validMessage(message, generation))
              throw new Error("invalid worker envelope");
            if (
              message.type === "result" &&
              message.body.byteLength <= config.maxFrameBytes
            )
              decoded.set(message.body, decodeWorkerBody(message.body));
            callbacks.onMessage(message);
          } catch {
            callbacks.onFault("invalid worker reply", true);
          }
        };
        worker.addEventListener("messageerror", () =>
          callbacks.onFault("worker messageerror", true),
        );
        worker.addEventListener("error", () =>
          callbacks.onFault("worker thread error"),
        );
        worker.addEventListener("close", () =>
          callbacks.onFault("worker thread closed"),
        );
        return {
          send: (job, budgetMs) =>
            worker.postMessage({
              type: "request",
              id: job.id,
              incarnation,
              generation,
              operation: job.operation,
              budgetMs,
              body: job.body,
              requiredRedactionVersion: job.requiredRedactionVersion,
            }),
          cancel: (id) => worker.postMessage({ type: "cancel", id }),
          push: (version, body) =>
            worker.postMessage({ type: "redaction", version, body }),
          terminate,
        };
      },
    });
    pool = new SharedWorkerThreadPool(facade, config, decoded);
    return pool;
  }

  createKindHost(kind: PoolKind): WorkerRequestHost {
    const pool = this;
    return {
      kind,
      get state() {
        return {
          kind,
          pid: pool.closing || !pool.running ? null : process.pid,
          generation: pool.generation,
          pending: pool.pending,
          disabled: false,
          closed: Boolean(pool.closing),
          retryAt: 0,
        };
      },
      request: (operation, payload, options) =>
        pool.request(kind, operation, payload, options),
    };
  }

  private async request(
    kind: PoolKind,
    operation: PoolOperation,
    payload: unknown,
    options: {
      timeoutMs?: number;
      signal?: AbortSignal;
      pin?: WorkerPin;
    } = {},
  ): Promise<unknown> {
    if (this.closing) throw new WorkerUnavailable("worker closed");
    const timeoutMs = options.timeoutMs ?? 5_000;
    if (
      !Number.isInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > this.config.maxDeadlineMs
    )
      throw new WorkerOperationError("invalid_deadline");
    if (options.signal?.aborted) throw new WorkerOperationError("cancelled");
    if (operation === "scan") {
      const scan = payload as ScanPayload | undefined;
      if (
        (scan?.action === "open" && options.pin) ||
        ((scan?.action === "next" || scan?.action === "close") && !options.pin)
      )
        throw new WorkerUnavailable("invalid scan pin");
    }
    let body: SharedArrayBuffer;
    try {
      body = encodeWorkerBody(payload);
    } catch {
      throw new WorkerOperationError("payload_not_cloneable");
    }
    if (body.byteLength > this.config.maxFrameBytes)
      throw new WorkerOperationError("payload_too_large");
    this.pending++;
    try {
      const result = await this.facade.submit(
        {
          kind,
          operation,
          body,
          bodyBytes: body.byteLength,
          timeoutMs,
          pin: options.pin,
          requiresRedaction:
            operation === "ingestDirect" || operation === "prepareBatch",
        },
        options.signal,
      );
      return this.decoded.get(result.body);
    } catch (error) {
      if (options.signal?.aborted) throw new WorkerOperationError("cancelled");
      if (error instanceof WorkerPoolClientError) {
        if (["unavailable", "queue_full"].includes(error.reason))
          throw new WorkerUnavailable(error.reason);
        throw new WorkerOperationError(error.reason);
      }
      throw error;
    } finally {
      this.pending--;
    }
  }

  pushVersion(event: VersionEvent): void {
    this.facade.pushVersion(event);
  }

  close(): Promise<void> {
    return (this.closing ??= this.facade.close());
  }
}
