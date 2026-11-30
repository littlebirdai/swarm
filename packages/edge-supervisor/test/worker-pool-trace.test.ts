import { expect, test } from "bun:test";
import {
  createInitialWorkerPoolState,
  transitionWorkerPool,
} from "../src/worker-pool-state";
import {
  DEFAULT_WORKER_POOL_CONFIG as config,
  type PoolJob,
  type PoolStatus,
  type WorkerPoolEvent,
  type WorkerSlotStatus,
} from "../src/worker-pool-types";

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
  A4: { type: "submit", job: { ...job, bodyBytes: config.maxQueuedBytes + 1 } },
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
  B6: {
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
  B9: { type: "sweep", wall: 80_000 },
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
  D9: { type: "deadline", id: job.id },
  D10: { type: "deadline", id: job.id },
  D11: { type: "deadline", id: job.id },
  D12: { type: "confirmation", id: job.id },
  D13: { type: "confirmation", id: job.id },
  D14: { type: "deadline", id: "unknown" },
};

for (const [row, event] of Object.entries(rows)) {
  for (const [status, slotStatus] of columns) {
    test(`${row} ${status}/${slotStatus}`, () => {
      const state = createInitialWorkerPoolState();
      state.status = status;
      state.version = 2;
      if (row === "B9") state.sweep = { wall: 0, mono: 0 };
      if (["C2", "D11", "D13"].includes(row)) state.wakeUntil = 100;
      if (row === "C3") state.crashes = [1, 2];
      if (["D6", "D9", "C5"].includes(row) && status === "running")
        state.queue = [
          {
            ...job,
            id: row === "C5" ? "1.2" : job.id,
            requiredRedactionVersion: 2,
          },
        ];
      const occupied = slotStatus === "busy" || slotStatus === "draining";
      Object.assign(state.workers[0], {
        status: slotStatus,
        generation: identity.generation,
        pushedVersion: 2,
        retryAtMs: row === "C4" ? 25 : 0,
        lastHeartbeatMs: row === "B8" ? -10_000 : 0,
        timer:
          ["starting", "syncing", "restarting"].includes(slotStatus) ||
          (row === "B13" && ["ready", "busy"].includes(slotStatus))
            ? 1
            : undefined,
        inflight: occupied
          ? [
              {
                ...job,
                id: ["D6", "D9"].includes(row) ? "1.2" : job.id,
                cancelling: ["D4", "D5", "D8", "D12", "D13"].includes(row),
              },
            ]
          : [],
      });
      const before = structuredClone(state);
      const next = transitionWorkerPool(state, event, config, 10, 3);
      expect(state).toEqual(before);
      expect(columns).toContainEqual([
        next.state.status,
        next.state.workers[0].status,
      ]);
      if (["A8", "B11", "D14"].includes(row)) {
        if (row === "A8") expect(next.state.status).toBe("stopped");
        else expect(next.actions).toEqual([]);
      }
      if (row === "D1" && occupied)
        expect(next.actions).toContainEqual({
          type: "resolve",
          id: job.id,
          generation: identity.generation,
          body: empty,
        });
      if (row === "D7" && occupied) {
        expect(next.state.workers[0].inflight[0].cancelling).toBe(true);
        expect(next.actions).toContainEqual({
          type: "reject",
          id: job.id,
          reason: "cancelled",
        });
      }
      const live = !["stopped", "restarting"].includes(slotStatus);
      if (row === "C3" && live && status === "running") {
        expect(next.state.status).toBe("stopped");
        expect(
          next.actions.find((action) => action.type === "fault"),
        ).toBeDefined();
      }
      if (row === "C2" && live && status === "running") {
        expect(next.state.workers[0].status).toBe("restarting");
        expect(next.state.crashes).toEqual([]);
      }
      if (row === "C4" && slotStatus === "restarting")
        expect(
          next.actions.find((action) => action.type === "arm"),
        ).toMatchObject({ delayMs: 15 });
      if (row === "C5" && slotStatus === "restarting")
        expect(next.state.workers[0].status).toBe("starting");
      if (row === "D9" && status === "running")
        expect(next.actions).toContainEqual({
          type: "reject",
          id: job.id,
          reason: "redaction_not_ready",
        });
      if (row === "D4" && occupied)
        expect(next.state.workers[0].inflight).toHaveLength(1);
      if (row === "D3" && occupied)
        expect(next.actions).toContainEqual({
          type: "reject",
          id: job.id,
          reason: "result_too_large",
        });
      if (row === "B2" && slotStatus === "starting")
        expect(next.state.workers[0].status).toBe("syncing");
    });
  }
}
