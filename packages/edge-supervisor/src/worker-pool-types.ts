export type PoolStatus = "new" | "running" | "draining" | "stopped";
export type WorkerSlotStatus =
  | "stopped"
  | "starting"
  | "syncing"
  | "ready"
  | "busy"
  | "draining"
  | "restarting";
export type WorkerIdentity = { incarnation: number; generation: number };
export type PoolJob = {
  id: string;
  kind: string;
  operation: string;
  body: SharedArrayBuffer;
  bodyBytes: number;
  deadlineMs: number;
  pin?: WorkerIdentity;
  requiresRedaction: boolean;
  requiredRedactionVersion: number;
  cancelling: boolean;
};
export type WorkerSlotState = {
  slot: number;
  status: WorkerSlotStatus;
  generation: number;
  inflight: PoolJob[];
  retryAtMs: number;
  lastHeartbeatMs: number;
  ackedVersion: number;
  pushedVersion: number;
  openCursors: number;
  retainedBytes: number;
  marked: boolean;
  timer?: number;
};
export type WorkerPoolConfig = {
  poolSize: number;
  maxInflightPerWorker: number;
  maxQueue: number;
  maxQueuedBytes: number;
  maxFrameBytes: number;
  maxSnapshotBytes: number;
  maxOpenCursors: number;
  maxDeadlineMs: number;
  heartbeatIntervalMs: number;
  heartbeatTimeoutMs: number;
  readyTimeoutMs: number;
  cancelTimeoutMs: number;
  wakeGraceMs: number;
  retainedBytesWatermark: number;
  maxRestarts: number;
  restartWindowMs: number;
  backoffMs: readonly number[];
};
export const DEFAULT_WORKER_POOL_CONFIG: WorkerPoolConfig = {
  poolSize: 1,
  maxInflightPerWorker: 4,
  maxQueue: 32,
  maxQueuedBytes: 32 * 1024 * 1024,
  maxFrameBytes: 16 * 1024 * 1024,
  maxSnapshotBytes: 4 * 1024 * 1024,
  maxOpenCursors: 4,
  maxDeadlineMs: 60_000,
  heartbeatIntervalMs: 1_000,
  heartbeatTimeoutMs: 8_000,
  readyTimeoutMs: 10_000,
  cancelTimeoutMs: 2_000,
  wakeGraceMs: 3_000,
  retainedBytesWatermark: 32 * 1024 * 1024,
  maxRestarts: 3,
  restartWindowMs: 600_000,
  backoffMs: [1_000, 5_000],
};
export type WorkerPoolState = {
  status: PoolStatus;
  incarnation: number;
  workers: WorkerSlotState[];
  queue: PoolJob[];
  crashes: number[];
  version: number;
  lastGoodVersion: number;
  snapshot: SharedArrayBuffer;
  wakeUntil: number;
  sweep?: { wall: number; mono: number };
  nextToken: number;
};
export type WorkerPoolFailureReason = string;
export type VersionEvent = {
  type: "version";
  version: number;
  snapshot?: SharedArrayBuffer;
};
export type WorkerMessage =
  | { type: "ready"; generation: number }
  | { type: "redactionAck"; version: number }
  | { type: "heartbeat"; openCursors: number; retainedBytes: number }
  | { type: "result"; id: string; body: SharedArrayBuffer; openCursors: number }
  | { type: "error"; id: string; code: string; openCursors: number }
  | { type: "cancelAck"; id: string; openCursors: number }
  | { type: "fatal"; reason: string };
export type WorkerPoolEvent =
  | { type: "submit"; job: PoolJob }
  | { type: "start" | "stop" | "drain" }
  | VersionEvent
  | { type: "cancel" | "deadline" | "confirmation"; id: string }
  | { type: "sweep"; wall: number }
  | ({
      slot: number;
      incarnation: number;
      generation: number;
    } & (
      | { type: "message"; message: WorkerMessage }
      | { type: "fault"; reason: string; counted: boolean }
      | { type: "slotTimer"; token: number }
    ));
export type WorkerPoolAction =
  | { type: "spawn" | "terminate"; slot: number; generation: number }
  | {
      type: "send";
      slot: number;
      generation: number;
      job: PoolJob;
      budgetMs: number;
    }
  | { type: "cancel"; slot: number; generation: number; id: string }
  | {
      type: "push";
      slot: number;
      generation: number;
      version: number;
      snapshot: SharedArrayBuffer;
    }
  | { type: "resolve"; id: string; generation: number; body: SharedArrayBuffer }
  | { type: "reject"; id: string; reason: WorkerPoolFailureReason }
  | { type: "arm"; key: string; delayMs: number; event: WorkerPoolEvent }
  | { type: "disarm"; key: string }
  | { type: "fault"; reason: string };
