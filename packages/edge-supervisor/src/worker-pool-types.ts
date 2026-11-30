export type PoolStatus = "running" | "draining" | "stopped";

export type WorkerSlotStatus =
  | "stopped"
  | "starting"
  | "ready"
  | "busy"
  | "draining"
  | "crashed"
  | "restarting";

export type PoolJob = {
  readonly id: string;
  readonly kind: string;
  readonly operation: string;
  readonly payload: unknown;
  readonly deadlineMs: number;
  readonly pinnedGeneration?: number;
  readonly retryable: boolean;
  readonly attempts: number;
  readonly maxAttempts: number;
};

export type WorkerSlotState = {
  readonly slot: number;
  readonly status: WorkerSlotStatus;
  readonly generation: number;
  readonly inflight: ReadonlyArray<PoolJob>;
  readonly retryAtMs: number;
  readonly lastHeartbeatMs: number;
};

export type WorkerPoolConfig = {
  readonly poolSize: number;
  readonly maxInflightPerWorker: number;
  readonly maxQueue: number;
  readonly maxRestarts: number;
  readonly restartWindowMs: number;
  readonly backoffMs: readonly number[];
  readonly heartbeatTimeoutMs: number;
};

export const DEFAULT_WORKER_POOL_CONFIG: WorkerPoolConfig = {
  poolSize: 1,
  maxInflightPerWorker: 4,
  maxQueue: 32,
  maxRestarts: 3,
  restartWindowMs: 600_000,
  backoffMs: [1_000, 5_000, 30_000],
  heartbeatTimeoutMs: 8_000,
};

export type WorkerPoolState = {
  readonly status: PoolStatus;
  readonly workers: ReadonlyArray<WorkerSlotState>;
  readonly queue: ReadonlyArray<PoolJob>;
  readonly nextGeneration: number;
  readonly crashes: ReadonlyArray<number>;
};

export type WorkerPoolFailureReason =
  | "unavailable"
  | "queue_full"
  | "cancelled"
  | "deadline"
  | "operation_failed";

export type WorkerPoolEvent =
  | { readonly type: "submit"; readonly job: PoolJob; readonly nowMs: number }
  | {
      readonly type: "workerReady";
      readonly slot: number;
      readonly generation: number;
      readonly nowMs: number;
    }
  | {
      readonly type: "workerHeartbeat";
      readonly slot: number;
      readonly generation: number;
      readonly nowMs: number;
    }
  | {
      readonly type: "jobCompleted";
      readonly slot: number;
      readonly generation: number;
      readonly jobId: string;
      readonly ok: boolean;
      readonly result?: unknown;
      readonly error?: string;
    }
  | { readonly type: "jobCancelled"; readonly jobId: string }
  | {
      readonly type: "jobTimedOut";
      readonly jobId: string;
      readonly nowMs: number;
    }
  | {
      readonly type: "workerCrashed";
      readonly slot: number;
      readonly generation: number;
      readonly reason: string;
      readonly nowMs: number;
      readonly waking: boolean;
    }
  | {
      readonly type: "restartDue";
      readonly slot: number;
      readonly nowMs: number;
    }
  | { readonly type: "drain" }
  | { readonly type: "stop" };

export type WorkerPoolAction =
  | {
      readonly type: "spawnWorker";
      readonly slot: number;
      readonly generation: number;
    }
  | {
      readonly type: "terminateWorker";
      readonly slot: number;
      readonly generation: number;
    }
  | {
      readonly type: "sendJob";
      readonly slot: number;
      readonly generation: number;
      readonly job: PoolJob;
    }
  | {
      readonly type: "cancelJob";
      readonly slot: number;
      readonly generation: number;
      readonly jobId: string;
    }
  | {
      readonly type: "resolveJob";
      readonly jobId: string;
      readonly generation: number;
      readonly result: unknown;
    }
  | {
      readonly type: "rejectJob";
      readonly jobId: string;
      readonly reason: WorkerPoolFailureReason;
      readonly message: string;
    }
  | {
      readonly type: "scheduleRestart";
      readonly slot: number;
      readonly delayMs: number;
    };
