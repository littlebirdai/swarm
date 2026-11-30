import { expect } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { adjust } from "effect/testing/TestClock";
import {
  createInitialWorkerPoolState,
  transitionWorkerPool,
  WorkerPool,
  WorkerPoolLive,
  type PoolJob,
  type WorkerPoolAction,
  type WorkerPoolConfig,
  type WorkerPoolEvent,
  type WorkerPoolState,
  type WorkerThreadCallbacks,
  type WorkerThreadHandle,
} from "../src/effect";

const POOL_CODE = { running: "R", draining: "D", stopped: "S" } as const;
const SLOT_CODE = {
  stopped: "I",
  starting: "S",
  ready: "R",
  busy: "B",
  draining: "D",
  crashed: "C",
  restarting: "X",
} as const;

function code(state: WorkerPoolState): string {
  return `${POOL_CODE[state.status]}/${state.workers.map((w) => SLOT_CODE[w.status]).join("+")}`;
}

function actionNames(actions: ReadonlyArray<WorkerPoolAction>): string[] {
  return actions.map((action) =>
    action.type === "rejectJob" ? `rejectJob:${action.reason}` : action.type,
  );
}

type Trace = { state: WorkerPoolState; triples: string[]; actions: string[][] };

function makeTrace(config: Partial<WorkerPoolConfig> = {}) {
  const full: WorkerPoolConfig = {
    poolSize: 1,
    maxInflightPerWorker: 1,
    maxQueue: 2,
    maxRestarts: 3,
    restartWindowMs: 600_000,
    backoffMs: [1_000, 5_000, 30_000],
    heartbeatTimeoutMs: 8_000,
    ...config,
  };
  const trace: Trace = {
    state: createInitialWorkerPoolState(full),
    triples: [],
    actions: [],
  };
  const apply = (event: WorkerPoolEvent) => {
    const next = transitionWorkerPool(trace.state, event, full);
    trace.triples.push(
      `${code(trace.state)} ${event.type} ${code(next.state)}`,
    );
    trace.actions.push(actionNames(next.actions));
    trace.state = next.state;
    return next.actions;
  };
  return { trace, apply };
}

function job(id: string, extra: Partial<PoolJob> = {}): PoolJob {
  return {
    id,
    kind: "scan",
    operation: "scan",
    payload: null,
    deadlineMs: 60_000,
    retryable: false,
    attempts: 0,
    maxAttempts: 1,
    ...extra,
  };
}

function readyBusy(apply: (event: WorkerPoolEvent) => unknown, id = "j1") {
  apply({ type: "submit", job: job(id), nowMs: 0 });
  apply({ type: "workerReady", slot: 0, generation: 1, nowMs: 0 });
}

it.effect("observed: a crash at each slot step", () =>
  Effect.sync(() => {
    const starting = makeTrace();
    starting.apply({ type: "submit", job: job("j1"), nowMs: 0 });
    starting.apply({
      type: "workerCrashed",
      slot: 0,
      generation: 1,
      reason: "spawn",
      nowMs: 1,
      waking: false,
    });
    expect(starting.trace.triples).toEqual([
      "R/I submit R/S",
      "R/S workerCrashed R/X",
    ]);
    expect(starting.trace.actions[1]).toEqual([
      "terminateWorker",
      "rejectJob:unavailable",
      "scheduleRestart",
    ]);

    const busy = makeTrace();
    readyBusy(busy.apply);
    busy.apply({
      type: "workerCrashed",
      slot: 0,
      generation: 1,
      reason: "send",
      nowMs: 1,
      waking: false,
    });
    busy.apply({
      type: "workerCrashed",
      slot: 0,
      generation: 1,
      reason: "close after terminate",
      nowMs: 2,
      waking: false,
    });
    expect(busy.trace.triples).toEqual([
      "R/I submit R/S",
      "R/S workerReady R/B",
      "R/B workerCrashed R/X",
      "R/X workerCrashed R/X",
    ]);
    expect(busy.trace.actions[2]).toEqual([
      "terminateWorker",
      "rejectJob:unavailable",
      "scheduleRestart",
    ]);
    expect(busy.trace.actions[3]).toEqual([]);

    const ready = makeTrace();
    readyBusy(ready.apply);
    ready.apply({
      type: "jobCompleted",
      slot: 0,
      generation: 1,
      jobId: "j1",
      ok: true,
      result: 1,
    });
    ready.apply({
      type: "workerCrashed",
      slot: 0,
      generation: 1,
      reason: "idle",
      nowMs: 1,
      waking: false,
    });
    expect(ready.trace.triples.slice(2)).toEqual([
      "R/B jobCompleted R/R",
      "R/R workerCrashed R/X",
    ]);
    expect(ready.trace.state.crashes).toEqual([1]);

    const draining = makeTrace();
    readyBusy(draining.apply);
    draining.apply({ type: "drain" });
    draining.apply({
      type: "workerCrashed",
      slot: 0,
      generation: 1,
      reason: "drain",
      nowMs: 1,
      waking: false,
    });
    expect(draining.trace.triples.slice(2)).toEqual([
      "R/B drain D/D",
      "D/D workerCrashed S/I",
    ]);
    expect(draining.trace.state.crashes).toEqual([]);
  }),
);

it.effect("observed: an early restart timer is dropped with no rearm", () =>
  Effect.sync(() => {
    const { trace, apply } = makeTrace();
    readyBusy(apply);
    apply({ type: "submit", job: job("j2"), nowMs: 0 });
    apply({
      type: "workerCrashed",
      slot: 0,
      generation: 1,
      reason: "crash",
      nowMs: 10,
      waking: false,
    });
    const early = apply({ type: "restartDue", slot: 0, nowMs: 1_009 });
    expect(early).toEqual([]);
    const later = apply({ type: "submit", job: job("j3"), nowMs: 999_999 });
    expect(actionNames(later)).toEqual(["rejectJob:unavailable"]);
    expect(trace.triples.slice(3)).toEqual([
      "R/B workerCrashed R/X",
      "R/X restartDue R/X",
      "R/X submit R/X",
    ]);
  }),
);

it.effect(
  "observed: an in-flight deadline counts a crash and rejects as unavailable",
  () =>
    Effect.sync(() => {
      const { trace, apply } = makeTrace();
      readyBusy(apply);
      apply({ type: "workerHeartbeat", slot: 0, generation: 1, nowMs: 30_000 });
      apply({ type: "jobTimedOut", jobId: "j1", nowMs: 60_000 });
      expect(trace.triples.slice(2)).toEqual([
        "R/B workerHeartbeat R/B",
        "R/B jobTimedOut R/X",
      ]);
      expect(trace.actions[3]).toEqual([
        "terminateWorker",
        "rejectJob:unavailable",
        "scheduleRestart",
      ]);
      expect(trace.state.crashes).toEqual([60_000]);
    }),
);

it.effect("observed: the restart limit stops the pool for good", () =>
  Effect.sync(() => {
    const { trace, apply } = makeTrace();
    for (let generation = 1; generation <= 3; generation++) {
      apply({ type: "submit", job: job(`j${generation}`), nowMs: generation });
      apply({
        type: "workerCrashed",
        slot: 0,
        generation,
        reason: "crash",
        nowMs: generation * 10,
        waking: false,
      });
      if (generation < 3) {
        apply({ type: "restartDue", slot: 0, nowMs: 1_000_000 });
      }
    }
    apply({ type: "submit", job: job("later"), nowMs: 2_000_000 });
    apply({ type: "restartDue", slot: 0, nowMs: 3_000_000 });
    expect(trace.triples).toEqual([
      "R/I submit R/S",
      "R/S workerCrashed R/X",
      "R/X restartDue R/I",
      "R/I submit R/S",
      "R/S workerCrashed R/X",
      "R/X restartDue R/I",
      "R/I submit R/S",
      "R/S workerCrashed S/I",
      "S/I submit S/I",
      "S/I restartDue S/I",
    ]);
    expect(trace.actions[7]).toEqual([
      "terminateWorker",
      "rejectJob:unavailable",
    ]);
    expect(trace.actions[8]).toEqual(["rejectJob:unavailable"]);
    expect(trace.state.status).toBe("stopped");
  }),
);

it.effect("observed: cancel releases capacity before the worker confirms", () =>
  Effect.sync(() => {
    const { trace, apply } = makeTrace();
    readyBusy(apply);
    apply({ type: "submit", job: job("j2"), nowMs: 0 });
    const cancel = apply({ type: "jobCancelled", jobId: "j1" });
    const duplicate = apply({ type: "jobCancelled", jobId: "j1" });
    const late = apply({
      type: "jobCompleted",
      slot: 0,
      generation: 1,
      jobId: "j1",
      ok: true,
      result: "late",
    });
    expect(actionNames(cancel)).toEqual([
      "rejectJob:cancelled",
      "cancelJob",
      "sendJob",
    ]);
    expect(duplicate).toEqual([]);
    expect(late).toEqual([]);
    expect(trace.triples.slice(3)).toEqual([
      "R/B jobCancelled R/B",
      "R/B jobCancelled R/B",
      "R/B jobCompleted R/B",
    ]);
  }),
);

it.effect("observed: cancel during drain stops the worker at once", () =>
  Effect.sync(() => {
    const { trace, apply } = makeTrace();
    readyBusy(apply);
    apply({ type: "drain" });
    const cancel = apply({ type: "jobCancelled", jobId: "j1" });
    expect(actionNames(cancel)).toEqual([
      "rejectJob:cancelled",
      "cancelJob",
      "terminateWorker",
    ]);
    expect(trace.triples.slice(2)).toEqual([
      "R/B drain D/D",
      "D/D jobCancelled S/I",
    ]);
  }),
);

it.effect(
  "observed: submit while every slot restarts is rejected with queue room",
  () =>
    Effect.sync(() => {
      const { trace, apply } = makeTrace();
      readyBusy(apply);
      apply({
        type: "workerCrashed",
        slot: 0,
        generation: 1,
        reason: "crash",
        nowMs: 1,
        waking: false,
      });
      const rejected = apply({ type: "submit", job: job("j2"), nowMs: 2 });
      expect(actionNames(rejected)).toEqual(["rejectJob:unavailable"]);
      expect(trace.triples.at(-1)).toBe("R/X submit R/X");
    }),
);

it.effect("observed: a retry goes ahead of unsent jobs and past maxQueue", () =>
  Effect.sync(() => {
    const { trace, apply } = makeTrace({ poolSize: 2, maxQueue: 1 });
    apply({
      type: "submit",
      job: job("retry", { retryable: true, maxAttempts: 2 }),
      nowMs: 0,
    });
    apply({ type: "workerReady", slot: 0, generation: 1, nowMs: 0 });
    apply({ type: "submit", job: job("held"), nowMs: 0 });
    apply({ type: "workerReady", slot: 1, generation: 2, nowMs: 0 });
    apply({ type: "submit", job: job("unsent"), nowMs: 0 });
    apply({
      type: "workerCrashed",
      slot: 0,
      generation: 1,
      reason: "crash",
      nowMs: 1,
      waking: false,
    });
    expect(trace.state.queue.map((j) => j.id)).toEqual(["retry", "unsent"]);
    expect(trace.triples.at(-1)).toBe("R/B+B workerCrashed R/X+B");
  }),
);

it.effect(
  "observed: a crash rejects unsent jobs when no other slot is live",
  () =>
    Effect.sync(() => {
      const { trace, apply } = makeTrace();
      readyBusy(apply);
      apply({ type: "submit", job: job("unsent"), nowMs: 0 });
      const crash = apply({
        type: "workerCrashed",
        slot: 0,
        generation: 1,
        reason: "crash",
        nowMs: 1,
        waking: false,
      });
      expect(actionNames(crash)).toEqual([
        "terminateWorker",
        "rejectJob:unavailable",
        "rejectJob:unavailable",
        "scheduleRestart",
      ]);
      expect(trace.state.queue).toEqual([]);
    }),
);

it.effect("observed: a new pool restarts generations at 1", () =>
  Effect.sync(() => {
    const first = makeTrace();
    readyBusy(first.apply);
    expect(first.trace.state.workers[0]?.generation).toBe(1);
    const recreated = makeTrace();
    recreated.apply({ type: "submit", job: job("j1"), nowMs: 0 });
    expect(recreated.trace.state.workers[0]?.generation).toBe(1);
    const stale = recreated.apply({
      type: "workerReady",
      slot: 0,
      generation: 1,
      nowMs: 0,
    });
    expect(actionNames(stale)).toEqual(["sendJob"]);
  }),
);

type ScriptedWorker = {
  readonly generation: number;
  readonly callbacks: WorkerThreadCallbacks;
  readonly sent: PoolJob[];
  readonly cancelled: string[];
  terminated: boolean;
};

function makeExecutor(
  config: Partial<WorkerPoolConfig>,
  hooks: {
    onSpawn?: () => void;
    onSend?: (job: PoolJob) => void;
  } = {},
) {
  const workers: ScriptedWorker[] = [];
  const layer = WorkerPoolLive({
    config,
    spawn: (_slot, generation, callbacks): WorkerThreadHandle => {
      const worker: ScriptedWorker = {
        generation,
        callbacks,
        sent: [],
        cancelled: [],
        terminated: false,
      };
      workers.push(worker);
      hooks.onSpawn?.();
      return {
        send: (sent) => {
          hooks.onSend?.(sent);
          worker.sent.push(sent);
        },
        cancel: (jobId) => {
          worker.cancelled.push(jobId);
        },
        terminate: () => {
          worker.terminated = true;
        },
      };
    },
  });
  return { workers, layer };
}

it.effect("observed: stop during spawn leaks the returned handle", () => {
  let stopDuringSpawn: (() => void) | undefined;
  const { workers, layer } = makeExecutor(
    { poolSize: 1 },
    { onSpawn: () => stopDuringSpawn?.() },
  );
  return Effect.gen(function* () {
    const pool = yield* WorkerPool;
    stopDuringSpawn = () => {
      Effect.runFork(pool.stop());
    };
    const submitted = yield* Effect.forkScoped(
      Effect.result(
        pool.submit({ kind: "scan", operation: "scan", payload: 1 }),
      ),
    );
    yield* adjust(0);
    const outcome = yield* Fiber.join(submitted);
    expect(outcome._tag).toBe("Failure");
    expect((yield* pool.state()).status).toBe("stopped");
    expect(workers).toHaveLength(1);
    expect(workers[0]?.terminated).toBe(false);
  }).pipe(Effect.provide(layer));
});

it.effect("observed: a DataCloneError on send is counted as a crash", () => {
  const { workers, layer } = makeExecutor(
    { poolSize: 1 },
    {
      onSend: () => {
        throw new DOMException("could not be cloned", "DataCloneError");
      },
    },
  );
  return Effect.gen(function* () {
    const pool = yield* WorkerPool;
    const submitted = yield* Effect.forkScoped(
      Effect.result(
        pool.submit({ kind: "scan", operation: "scan", payload: () => 1 }),
      ),
    );
    yield* adjust(0);
    workers[0]?.callbacks.onReady();
    yield* adjust(0);
    const outcome = yield* Fiber.join(submitted);
    expect(outcome._tag).toBe("Failure");
    const state = yield* pool.state();
    expect(state.workers[0]?.status).toBe("restarting");
    expect(state.crashes).toHaveLength(1);
    expect(workers[0]?.terminated).toBe(true);
  }).pipe(Effect.provide(layer));
});

it.effect("observed: a result over 16 MiB resolves with no cap", () => {
  const { workers, layer } = makeExecutor({ poolSize: 1 });
  return Effect.gen(function* () {
    const pool = yield* WorkerPool;
    const submitted = yield* Effect.forkScoped(
      pool.submit({ kind: "scan", operation: "scan", payload: 1 }),
    );
    yield* adjust(0);
    workers[0]?.callbacks.onReady();
    yield* adjust(0);
    const large = "x".repeat(17 * 1024 * 1024);
    workers[0]?.callbacks.onResult(workers[0].sent[0]?.id ?? "", large);
    const outcome = yield* Fiber.join(submitted);
    expect((outcome.result as string).length).toBe(large.length);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "observed: cancel arms no confirmation timer and the hung worker stays",
  () => {
    const { workers, layer } = makeExecutor({
      poolSize: 1,
      maxInflightPerWorker: 1,
    });
    return Effect.gen(function* () {
      const pool = yield* WorkerPool;
      const first = yield* Effect.forkScoped(
        pool.submit({
          kind: "scan",
          operation: "scan",
          payload: 1,
          timeoutMs: 60_000,
        }),
      );
      yield* adjust(0);
      workers[0]?.callbacks.onReady();
      yield* adjust(0);
      const second = yield* Effect.forkScoped(
        pool.submit({
          kind: "scan",
          operation: "scan",
          payload: 2,
          timeoutMs: 60_000,
        }),
      );
      yield* adjust(0);
      yield* Fiber.interrupt(first);
      yield* adjust(0);
      expect(workers[0]?.cancelled).toHaveLength(1);
      expect(workers[0]?.sent).toHaveLength(2);
      for (let elapsed = 0; elapsed < 10_000; elapsed += 1_000) {
        workers[0]?.callbacks.onHeartbeat();
        yield* adjust(1_000);
      }
      expect(workers[0]?.terminated).toBe(false);
      expect((yield* pool.state()).workers[0]?.status).toBe("busy");
      yield* Fiber.interrupt(second);
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "observed: the deadline of a hung job tears down the worker but never settles the caller",
  () => {
    const { workers, layer } = makeExecutor({ poolSize: 1 });
    return Effect.gen(function* () {
      const pool = yield* WorkerPool;
      const submitted = yield* Effect.forkScoped(
        Effect.result(
          pool.submit({
            kind: "scan",
            operation: "scan",
            payload: 1,
            timeoutMs: 5_000,
          }),
        ),
      );
      yield* adjust(0);
      workers[0]?.callbacks.onReady();
      yield* adjust(0);
      for (let elapsed = 0; elapsed < 4_000; elapsed += 1_000) {
        workers[0]?.callbacks.onHeartbeat();
        yield* adjust(1_000);
      }
      expect(workers[0]?.terminated).toBe(false);
      workers[0]?.callbacks.onHeartbeat();
      yield* adjust(1_500);
      expect(workers[0]?.terminated).toBe(true);
      const state = yield* pool.state();
      expect(state.crashes).toHaveLength(1);
      expect(state.workers[0]?.status).toBe("restarting");
      expect(submitted.pollUnsafe()).toBeUndefined();
      yield* Fiber.interrupt(submitted);
    }).pipe(Effect.provide(layer));
  },
);
