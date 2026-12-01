import { expect, test } from "bun:test";
import {
  createInitialWorkerPoolState,
  transitionWorkerPool,
} from "../src/worker-pool-state";
import {
  DEFAULT_WORKER_POOL_CONFIG,
  type WorkerPoolAction,
  type PoolJob,
  type PoolStatus,
  type WorkerPoolEvent,
  type WorkerSlotStatus,
} from "../src/worker-pool-types";

const config = { ...DEFAULT_WORKER_POOL_CONFIG, poolSize: 1 };
const empty = new SharedArrayBuffer(0);
const job: PoolJob = {
  id: "1.1",
  kind: "scan",
  operation: "ping",
  body: empty,
  bodyBytes: 0,
  deadlineMs: 1000,
  requiresRedaction: false,
  requiredRedactionVersion: 0,
  cancelling: false,
};
const identity = { slot: 0, incarnation: 1, generation: 2 };
const columns: [PoolStatus, WorkerSlotStatus][] = [
  ["new", "stopped"],
  ["running", "stopped"],
  ["running", "starting"],
  ["running", "syncing"],
  ["running", "ready"],
  ["running", "busy"],
  ["running", "restarting"],
  ["draining", "stopped"],
  ["draining", "draining"],
  ["stopped", "stopped"],
];
const rows: Record<string, WorkerPoolEvent> = {
  A1: { type: "start" },
  A2: { type: "submit", job },
  A3: { type: "submit", job: { ...job, requiresRedaction: true } },
  A4Bytes: {
    type: "submit",
    job: {
      ...job,
      requiresRedaction: true,
      bodyBytes: config.maxQueuedBytes + 1,
    },
  },
  A4Count: { type: "submit", job: { ...job, requiresRedaction: true } },
  A5: {
    type: "submit",
    job: { ...job, pin: { incarnation: 2, generation: 1 } },
  },
  A6: { type: "submit", job: { ...job, deadlineMs: 0 } },
  A7: { type: "drain" },
  A8: { type: "stop" },
  A9: { type: "version", version: 3, snapshot: empty },
  A10: { type: "version", version: 3 },
  B1: { type: "fault", ...identity, reason: "spawn", counted: true },
  B2: {
    type: "message",
    ...identity,
    message: { type: "ready", generation: 2 },
  },
  B3: {
    type: "message",
    ...identity,
    message: { type: "redactionAck", version: 2 },
  },
  B4: {
    type: "message",
    ...identity,
    message: { type: "redactionAck", version: 1 },
  },
  B5: {
    type: "message",
    ...identity,
    message: { type: "heartbeat", retainedBytes: 0, openCursors: 1 },
  },
  B6Recycle: {
    type: "message",
    ...identity,
    message: {
      type: "heartbeat",
      retainedBytes: config.retainedBytesWatermark + 1,
      openCursors: 0,
    },
  },
  B6Mark: {
    type: "message",
    ...identity,
    message: {
      type: "heartbeat",
      retainedBytes: config.retainedBytesWatermark + 1,
      openCursors: 1,
    },
  },
  B7: { type: "sweep", wall: 1 },
  B8: { type: "sweep", wall: 10_000 },
  B9Wall: { type: "sweep", wall: 80_000 },
  B9Gap: { type: "sweep", wall: 80_000 },
  B10: { type: "slotTimer", ...identity, token: 1 },
  B11: {
    type: "fault",
    ...identity,
    incarnation: 0,
    reason: "old",
    counted: true,
  },
  B13: { type: "slotTimer", ...identity, token: 1 },
  B12: {
    type: "message",
    ...identity,
    message: { type: "fatal", reason: "bad envelope" },
  },
  B14: {
    type: "message",
    ...identity,
    message: { type: "redactionAck", version: 4 },
  },
  C1: { type: "fault", ...identity, reason: "close", counted: false },
  C2: { type: "fault", ...identity, reason: "close", counted: false },
  C3: { type: "fault", ...identity, reason: "close", counted: true },
  C4: { type: "slotTimer", ...identity, token: 1 },
  C5: { type: "slotTimer", ...identity, token: 1 },
  C6: { type: "fault", ...identity, reason: "post", counted: true },
  D1: {
    type: "message",
    ...identity,
    message: { type: "result", id: job.id, body: empty, openCursors: 1 },
  },
  D2: {
    type: "message",
    ...identity,
    message: {
      type: "error",
      id: job.id,
      code: "operation_failed",
      openCursors: 0,
    },
  },
  D3: {
    type: "message",
    ...identity,
    message: {
      type: "result",
      id: job.id,
      body: new SharedArrayBuffer(config.maxFrameBytes + 1),
      openCursors: 0,
    },
  },
  D4: {
    type: "message",
    ...identity,
    message: { type: "result", id: job.id, body: empty, openCursors: 1 },
  },
  D5: {
    type: "message",
    ...identity,
    message: { type: "cancelAck", id: job.id, openCursors: 0 },
  },
  D6: { type: "cancel", id: job.id },
  D7: { type: "cancel", id: job.id },
  D8: { type: "cancel", id: job.id },
  D8Settled: { type: "cancel", id: "unknown" },
  D9: { type: "deadline", id: job.id },
  D9Deadline: { type: "deadline", id: job.id },
  D10: { type: "deadline", id: job.id },
  D11: { type: "deadline", id: job.id },
  D12: { type: "confirmation", id: job.id },
  D13: { type: "confirmation", id: job.id },
  D14: { type: "deadline", id: "unknown" },
};

function cell(
  row: string,
  status: PoolStatus,
  slotStatus: WorkerSlotStatus,
  event: WorkerPoolEvent,
) {
  const state = createInitialWorkerPoolState(config);
  state.status = status;
  state.version = 2;
  state.lastGoodVersion = 2;
  state.nextToken = 1;
  if (row === "B9Wall") state.sweep = { wall: 0, mono: 0 };
  if (row === "B9Gap") state.sweep = { wall: 0, mono: -79_990 };
  if (["C2", "D11", "D13"].includes(row)) state.wakeUntil = 100;
  if (row === "C3") state.crashes = [1, 2];
  if (row === "D9") state.lastGoodVersion = 1;
  if (["D6", "D9", "D9Deadline", "C5"].includes(row) && status === "running")
    state.queue = [
      {
        ...job,
        id: row === "C5" ? "1.2" : job.id,
        requiredRedactionVersion: 2,
      },
    ];
  if (row === "A4Count")
    state.queue = Array.from({ length: config.maxQueue }, (_, n) => ({
      ...job,
      id: `2.${n}`,
    }));
  const occupied = slotStatus === "busy" || slotStatus === "draining";
  const ackedVersion = ["A3", "A4Bytes", "A4Count", "B4"].includes(row)
    ? 0
    : ["ready", "busy", "draining"].includes(slotStatus)
      ? 2
      : -1;
  const timerOwners: Partial<Record<string, WorkerSlotStatus[]>> = {
    B10: ["starting", "syncing"],
    B13: ["ready", "busy", "draining"],
    C4: ["restarting"],
    C5: ["restarting"],
  };
  const hasTimer =
    (timerOwners[row] ?? ["starting", "syncing", "restarting"]).includes(
      slotStatus,
    ) ||
    (["A7", "B4"].includes(row) &&
      ["ready", "busy", "draining"].includes(slotStatus));
  Object.assign(state.workers[0], {
    status: slotStatus,
    generation: identity.generation,
    ackedVersion,
    pushedVersion: 2,
    retryAtMs: row === "C4" ? 25 : 0,
    lastHeartbeatMs: ["B8", "B9Wall", "B9Gap"].includes(row) ? -10_000 : 0,
    timer: hasTimer ? 1 : undefined,
    inflight: occupied
      ? [
          {
            ...job,
            id: ["A2", "D6", "D9", "D9Deadline"].includes(row) ? "1.2" : job.id,
            cancelling: ["D4", "D5", "D8", "D12", "D13"].includes(row),
          },
        ]
      : [],
  });
  const before = structuredClone(state);
  const delivered =
    row === "B1" && event.type === "fault" && slotStatus !== "starting"
      ? { ...event, generation: 1 }
      : event;
  const next = transitionWorkerPool(state, delivered, config, 10, 3);
  expect(state).toEqual(before);
  if (row.startsWith("B9") && (status === "running" || status === "draining")) {
    expect(next.state.wakeUntil).toBe(
      10 + Math.max(config.wakeGraceMs, 2 * config.heartbeatIntervalMs),
    );
    if (
      ["starting", "syncing", "ready", "busy", "draining"].includes(slotStatus)
    )
      expect(next.state.workers[0].lastHeartbeatMs).toBe(10);
  }
  if (row === "B6Mark" && (slotStatus === "ready" || slotStatus === "busy"))
    expect(next.state.workers[0].marked).toBe(true);
  if (["C2", "D11", "D13"].includes(row))
    expect(next.state.crashes).toEqual([]);
  return next;
}

const current = { slot: 0, generation: 2 };
const nextGeneration = { slot: 0, generation: 3 };
const reject = (reason: string): WorkerPoolAction => ({
  type: "reject",
  id: job.id,
  reason,
});
const armSlot = (delayMs: number, owner = current): WorkerPoolAction => ({
  type: "arm",
  key: "slot.0",
  delayMs,
  event: { type: "slotTimer", ...owner, incarnation: 1, token: 2 },
});
const action: Record<string, WorkerPoolAction> = {
  clearJob: { type: "disarm", key: job.id },
  unavailable: reject("unavailable"),
  jobTimer: {
    type: "arm",
    key: job.id,
    delayMs: 990,
    event: { type: "deadline", id: job.id },
  },
  spawn: { type: "spawn", ...nextGeneration },
  readyTimer: armSlot(10_000, nextGeneration),
  send: { type: "send", ...current, job, budgetMs: 990 },
  queue_full: reject("queue_full"),
  deadline: reject("deadline"),
  clearSlot: { type: "disarm", key: "slot.0" },
  terminate: { type: "terminate", ...current },
  push3: { type: "push", ...current, version: 3, snapshot: empty },
  ackTimer: armSlot(10_000),
  restart: armSlot(1000),
  push2: { type: "push", ...current, version: 2, snapshot: empty },
  wakeRestart: armSlot(0),
  fault: { type: "fault", reason: "close" },
  earlyRestart: armSlot(15),
  resolve: {
    type: "resolve",
    id: job.id,
    generation: current.generation,
    body: empty,
  },
  operation_failed: reject("operation_failed"),
  result_too_large: reject("result_too_large"),
  cancelled: reject("cancelled"),
  cancel: { type: "cancel", ...current, id: job.id },
  confirmTimer: {
    type: "arm",
    key: job.id,
    delayMs: 990,
    event: { type: "confirmation", id: job.id },
  },
  redaction_not_ready: reject("redaction_not_ready"),
};

const expected: Record<string, string> = {
  A1: "running/stopped | - | - | - | - | - | - | - | - | -",
  A2: "clearJob unavailable | running/starting jobTimer spawn readyTimer | jobTimer | jobTimer | running/busy jobTimer send | jobTimer send | jobTimer | clearJob unavailable | clearJob unavailable | clearJob unavailable",
  A3: "clearJob unavailable | running/starting jobTimer spawn readyTimer | jobTimer | jobTimer | jobTimer | jobTimer | jobTimer | clearJob unavailable | clearJob unavailable | clearJob unavailable",
  A4Bytes:
    "clearJob unavailable | clearJob queue_full | clearJob queue_full | clearJob queue_full | clearJob queue_full | clearJob queue_full | clearJob queue_full | clearJob unavailable | clearJob unavailable | clearJob unavailable",
  A4Count:
    "clearJob unavailable | clearJob queue_full | clearJob queue_full | clearJob queue_full | clearJob queue_full | clearJob queue_full | clearJob queue_full | clearJob unavailable | clearJob unavailable | clearJob unavailable",
  A5: "clearJob unavailable | clearJob unavailable | clearJob unavailable | clearJob unavailable | clearJob unavailable | clearJob unavailable | clearJob unavailable | clearJob unavailable | clearJob unavailable | clearJob unavailable",
  A6: "clearJob unavailable | clearJob deadline | clearJob deadline | clearJob deadline | clearJob deadline | clearJob deadline | clearJob deadline | clearJob unavailable | clearJob unavailable | clearJob unavailable",
  A7: "stopped/stopped | stopped/stopped | stopped/stopped clearSlot terminate | stopped/stopped clearSlot terminate | stopped/stopped clearSlot terminate | draining/draining clearSlot | stopped/stopped clearSlot | - | - | -",
  A8: "stopped/stopped | stopped/stopped | stopped/stopped clearSlot terminate | stopped/stopped clearSlot terminate | stopped/stopped terminate | stopped/stopped terminate clearJob unavailable | stopped/stopped clearSlot | stopped/stopped | stopped/stopped terminate clearJob unavailable | -",
  A9: "- | - | - | push3 | push3 ackTimer | push3 ackTimer | - | - | - | -",
  A10: "- | - | - | - | - | - | - | - | - | -",
  B1: "- | - | running/restarting clearSlot terminate restart | - | - | - | - | - | - | -",
  B2: "- | - | running/syncing push2 | - | - | - | - | - | - | -",
  B3: "- | - | - | running/ready clearSlot | - | - | - | - | - | -",
  B4: "- | - | - | ackTimer | ackTimer | ackTimer | - | - | - | -",
  B5: "- | - | - | - | - | - | - | - | - | -",
  B6Recycle: "- | - | - | - | running/stopped terminate | - | - | - | - | -",
  B6Mark: "- | - | - | - | - | - | - | - | - | -",
  B7: "- | - | - | - | - | - | - | - | - | -",
  B8: "- | - | running/restarting clearSlot terminate restart | running/restarting clearSlot terminate restart | running/restarting terminate restart | running/restarting terminate clearJob unavailable restart | - | - | stopped/stopped terminate clearJob unavailable | -",
  B9Wall: "- | - | - | - | - | - | - | - | - | -",
  B9Gap: "- | - | - | - | - | - | - | - | - | -",
  B10: "- | - | running/restarting clearSlot terminate restart | running/restarting clearSlot terminate restart | - | - | - | - | - | -",
  B11: "- | - | - | - | - | - | - | - | - | -",
  B13: "- | - | - | - | running/restarting clearSlot terminate restart | running/restarting clearSlot terminate clearJob unavailable restart | - | - | - | -",
  B12: "- | - | running/restarting clearSlot terminate restart | running/restarting clearSlot terminate restart | running/restarting terminate restart | running/restarting terminate clearJob unavailable restart | - | - | stopped/stopped terminate clearJob unavailable | -",
  B14: "- | - | running/restarting clearSlot terminate restart | running/restarting clearSlot terminate restart | running/restarting terminate restart | running/restarting terminate clearJob unavailable restart | - | - | stopped/stopped terminate clearJob unavailable | -",
  C1: "- | - | running/restarting clearSlot terminate restart | running/restarting clearSlot terminate restart | running/restarting terminate restart | running/restarting terminate clearJob unavailable restart | - | - | stopped/stopped terminate clearJob unavailable | -",
  C2: "- | - | running/restarting clearSlot terminate wakeRestart | running/restarting clearSlot terminate wakeRestart | running/restarting terminate wakeRestart | running/restarting terminate clearJob unavailable wakeRestart | - | - | stopped/stopped terminate clearJob unavailable | -",
  C3: "- | - | stopped/stopped clearSlot terminate fault | stopped/stopped clearSlot terminate fault | stopped/stopped terminate fault | stopped/stopped terminate clearJob unavailable fault | - | - | stopped/stopped terminate clearJob unavailable | -",
  C4: "- | - | - | - | - | - | clearSlot earlyRestart | - | - | -",
  C5: "- | - | - | - | - | - | running/starting clearSlot spawn readyTimer | - | - | -",
  C6: "- | - | running/restarting clearSlot terminate restart | running/restarting clearSlot terminate restart | running/restarting terminate restart | running/restarting terminate clearJob unavailable restart | - | - | stopped/stopped terminate clearJob unavailable | -",
  D1: "- | - | - | - | - | running/ready clearJob resolve | - | - | stopped/stopped clearJob resolve terminate | -",
  D2: "- | - | - | - | - | running/ready clearJob operation_failed | - | - | stopped/stopped clearJob operation_failed terminate | -",
  D3: "- | - | - | - | - | running/ready clearJob result_too_large | - | - | stopped/stopped clearJob result_too_large terminate | -",
  D4: "- | - | - | - | - | - | - | - | - | -",
  D5: "- | - | - | - | - | running/ready clearJob | - | - | stopped/stopped clearJob terminate | -",
  D6: "- | clearJob cancelled | clearJob cancelled | clearJob cancelled | clearJob cancelled | clearJob cancelled | clearJob cancelled | - | - | -",
  D7: "- | - | - | - | - | clearJob cancelled cancel confirmTimer | - | - | clearJob cancelled cancel confirmTimer | -",
  D8: "- | - | - | - | - | - | - | - | - | -",
  D8Settled: "- | - | - | - | - | - | - | - | - | -",
  D9: "- | clearJob redaction_not_ready | clearJob redaction_not_ready | clearJob redaction_not_ready | clearJob redaction_not_ready | clearJob redaction_not_ready | clearJob redaction_not_ready | - | - | -",
  D9Deadline:
    "- | clearJob deadline | clearJob deadline | clearJob deadline | clearJob deadline | clearJob deadline | clearJob deadline | - | - | -",
  D10: "- | - | - | - | - | running/restarting clearJob deadline terminate restart | - | - | stopped/stopped clearJob deadline terminate | -",
  D11: "- | - | - | - | - | running/restarting clearJob deadline terminate wakeRestart | - | - | stopped/stopped clearJob deadline terminate | -",
  D12: "- | - | - | - | - | running/restarting terminate clearJob restart | - | - | stopped/stopped terminate clearJob | -",
  D13: "- | - | - | - | - | running/restarting terminate clearJob wakeRestart | - | - | stopped/stopped terminate clearJob | -",
  D14: "- | - | - | - | - | - | - | - | - | -",
};

for (const [row, event] of Object.entries(rows)) {
  const expectations = expected[row].split(" | ");
  expect(expectations).toHaveLength(columns.length);
  columns.forEach(([status, slotStatus], column) => {
    test(`${row} ${status}/${slotStatus}`, () => {
      const tokens = expectations[column].split(" ");
      const nextStatuses: [PoolStatus, WorkerSlotStatus] = tokens[0].includes(
        "/",
      )
        ? (tokens.shift()!.split("/") as [PoolStatus, WorkerSlotStatus])
        : [status, slotStatus];
      const actions = tokens
        .filter((token) => token !== "-")
        .map((token) => {
          const expectedAction = action[token];
          if (!expectedAction) throw new Error(`Unknown action ${token}`);
          return expectedAction;
        });
      const next = cell(row, status, slotStatus, event);
      expect([next.state.status, next.state.workers[0].status]).toEqual(
        nextStatuses,
      );
      expect(next.actions).toEqual(actions);
    });
  });
}

for (const [row, slotStatus, outcome] of [
  ["B8", "ready", "ignore"],
  ["B10", "starting", "uncounted"],
  ["B13", "ready", "uncounted"],
  ["C1", "ready", "uncounted"],
  ["B1", "starting", "counted"],
  ["B12", "ready", "counted"],
  ["C6", "ready", "counted"],
] as const) {
  test(`${row} in a wake window applies the event's crash policy`, () => {
    const state = createInitialWorkerPoolState(config);
    state.status = "running";
    state.wakeUntil = 100;
    state.nextToken = 1;
    Object.assign(state.workers[0], {
      status: slotStatus,
      generation: identity.generation,
      timer: 1,
      lastHeartbeatMs: -10_000,
    });
    const next = transitionWorkerPool(state, rows[row], config, 10, 3);
    const ignored = outcome === "ignore";
    expect([next.state.status, next.state.workers[0].status]).toEqual([
      "running",
      ignored ? "ready" : "restarting",
    ]);
    expect(next.state.crashes).toEqual(outcome === "counted" ? [10] : []);
    expect(next.actions).toEqual(
      ignored
        ? []
        : [
            action.clearSlot,
            action.terminate,
            outcome === "uncounted" ? action.wakeRestart : action.restart,
          ],
    );
  });
}
