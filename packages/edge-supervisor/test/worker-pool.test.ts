import { expect } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { adjust } from "effect/testing/TestClock";
import {
  WorkerPool,
  WorkerPoolLive,
  WorkerPoolQueueFullError,
  WorkerPoolUnavailableError,
  type PoolJob,
  type WorkerThreadCallbacks,
  type WorkerThreadHandle,
} from "../src/effect";

type ScriptedWorker = {
  readonly slot: number;
  readonly generation: number;
  readonly callbacks: WorkerThreadCallbacks;
  readonly sent: PoolJob[];
  readonly cancelled: string[];
  terminated: boolean;
};

function makeHarness(
  config?: Parameters<typeof WorkerPoolLive>[0]["config"],
  isWaking?: () => boolean,
) {
  const workers: ScriptedWorker[] = [];
  const layer = WorkerPoolLive({
    config,
    isWaking,
    spawn: (slot, generation, callbacks): WorkerThreadHandle => {
      const worker: ScriptedWorker = {
        slot,
        generation,
        callbacks,
        sent: [],
        cancelled: [],
        terminated: false,
      };
      workers.push(worker);
      return {
        send: (job) => {
          worker.sent.push(job);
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

it.effect(
  "transitions stopped -> starting -> busy -> ready on submit and reply",
  () => {
    const { workers, layer } = makeHarness();
    return Effect.gen(function* () {
      const pool = yield* WorkerPool;

      const initial = yield* pool.state();
      expect(initial.status).toBe("running");
      expect(initial.workers[0].status).toBe("stopped");

      const fiber = yield* Effect.forkScoped(
        pool.submit({ kind: "scan", operation: "scan", payload: { n: 1 } }),
      );
      yield* adjust(0);

      expect(workers).toHaveLength(1);
      const starting = yield* pool.state();
      expect(starting.workers[0].status).toBe("starting");
      expect(starting.queue).toHaveLength(1);

      workers[0].callbacks.onReady();
      yield* adjust(0);

      const busy = yield* pool.state();
      expect(busy.workers[0].status).toBe("busy");
      expect(busy.workers[0].inflight).toHaveLength(1);
      expect(workers[0].sent).toHaveLength(1);

      workers[0].callbacks.onResult(workers[0].sent[0].id, { ok: true });
      const outcome = yield* Fiber.join(fiber);
      expect(outcome).toEqual({ result: { ok: true }, generation: 1 });

      const ready = yield* pool.state();
      expect(ready.workers[0].status).toBe("ready");
      expect(ready.workers[0].inflight).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "enforces queue backpressure when inflight and queue are full",
  () => {
    const { workers, layer } = makeHarness({
      poolSize: 1,
      maxInflightPerWorker: 1,
      maxQueue: 1,
    });
    return Effect.gen(function* () {
      const pool = yield* WorkerPool;

      const f1 = yield* Effect.forkScoped(
        pool.submit({ kind: "scan", operation: "scan", payload: 1 }),
      );
      yield* adjust(0);
      workers[0].callbacks.onReady();
      yield* adjust(0);

      const f2 = yield* Effect.forkScoped(
        pool.submit({ kind: "scan", operation: "scan", payload: 2 }),
      );
      yield* adjust(0);

      const f3 = yield* Effect.result(
        pool.submit({ kind: "scan", operation: "scan", payload: 3 }),
      );
      expect(f3._tag).toBe("Failure");
      if (f3._tag === "Failure") {
        expect(f3.failure).toBeInstanceOf(WorkerPoolQueueFullError);
      }

      workers[0].callbacks.onResult(workers[0].sent[0].id, "r1");
      yield* adjust(0);
      expect(yield* Fiber.join(f1)).toEqual({ result: "r1", generation: 1 });
      expect(workers[0].sent).toHaveLength(2);

      workers[0].callbacks.onResult(workers[0].sent[1].id, "r2");
      expect(yield* Fiber.join(f2)).toEqual({ result: "r2", generation: 1 });
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "fences pinned stateful jobs across crashes and retries stateless jobs",
  () => {
    const { workers, layer } = makeHarness({
      poolSize: 1,
      maxInflightPerWorker: 2,
      maxQueue: 4,
      maxRestarts: 3,
      backoffMs: [100, 200, 300],
    });
    return Effect.gen(function* () {
      const pool = yield* WorkerPool;

      const f1 = yield* Effect.forkScoped(
        pool.submit({ kind: "ingest", operation: "ingest", payload: "open" }),
      );
      yield* adjust(0);
      workers[0].callbacks.onReady();
      yield* adjust(0);
      workers[0].callbacks.onResult(workers[0].sent[0].id, "opened");
      const opened = yield* Fiber.join(f1);
      expect(opened.generation).toBe(1);

      const pinned = yield* Effect.forkScoped(
        pool.submit({
          kind: "ingest",
          operation: "ingest",
          payload: "next",
          pinnedGeneration: opened.generation,
        }),
      );
      const retryable = yield* Effect.forkScoped(
        pool.submit({
          kind: "scan",
          operation: "scan",
          payload: "retry-me",
          retryable: true,
          maxAttempts: 2,
        }),
      );
      yield* adjust(0);

      workers[0].callbacks.onCrash("boom");
      yield* adjust(0);

      expect(workers[0].terminated).toBe(true);
      const pinnedResult = yield* Effect.result(Fiber.join(pinned));
      expect(pinnedResult._tag).toBe("Failure");
      if (pinnedResult._tag === "Failure") {
        expect(pinnedResult.failure).toBeInstanceOf(WorkerPoolUnavailableError);
      }

      const restarting = yield* pool.state();
      expect(restarting.workers[0].status).toBe("restarting");
      expect(restarting.queue).toHaveLength(1);

      workers[0].callbacks.onResult(workers[0].sent[2].id, "stale");
      yield* adjust(100);
      expect(workers).toHaveLength(2);
      expect(workers[1].generation).toBe(2);

      workers[1].callbacks.onReady();
      yield* adjust(0);
      expect(workers[1].sent).toHaveLength(1);

      workers[1].callbacks.onResult(workers[1].sent[0].id, "fresh");
      expect(yield* Fiber.join(retryable)).toEqual({
        result: "fresh",
        generation: 2,
      });
    }).pipe(Effect.provide(layer));
  },
);

it.effect("stops pool after reaching restart limit within window", () => {
  const { workers, layer } = makeHarness({
    poolSize: 1,
    maxRestarts: 3,
    restartWindowMs: 600_000,
    backoffMs: [50, 100, 200],
  });
  return Effect.gen(function* () {
    const pool = yield* WorkerPool;

    for (let i = 0; i < 3; i++) {
      const f = yield* Effect.forkScoped(
        pool.submit({ kind: "scan", operation: "scan", payload: i }),
      );
      yield* adjust(0);
      workers[i].callbacks.onCrash(`crash-${i}`);
      const res = yield* Effect.result(Fiber.join(f));
      expect(res._tag).toBe("Failure");
      if (i < 2) {
        yield* adjust(i === 0 ? 50 : 100);
      }
    }

    const stopped = yield* pool.state();
    expect(stopped.status).toBe("stopped");
    expect(stopped.workers[0].status).toBe("stopped");

    const rejected = yield* Effect.result(
      pool.submit({ kind: "scan", operation: "scan", payload: "after" }),
    );
    expect(rejected._tag).toBe("Failure");
    if (rejected._tag === "Failure") {
      expect(rejected.failure).toBeInstanceOf(WorkerPoolUnavailableError);
    }
  }).pipe(Effect.provide(layer));
});

it.effect("drains inflight jobs before stopping worker", () => {
  const { workers, layer } = makeHarness();
  return Effect.gen(function* () {
    const pool = yield* WorkerPool;

    const f1 = yield* Effect.forkScoped(
      pool.submit({ kind: "scan", operation: "scan", payload: 1 }),
    );
    yield* adjust(0);
    workers[0].callbacks.onReady();
    yield* adjust(0);

    yield* pool.drain();
    const draining = yield* pool.state();
    expect(draining.status).toBe("draining");
    expect(draining.workers[0].status).toBe("draining");
    expect(workers[0].terminated).toBe(false);

    const rejected = yield* Effect.result(
      pool.submit({ kind: "scan", operation: "scan", payload: 2 }),
    );
    expect(rejected._tag).toBe("Failure");

    workers[0].callbacks.onResult(workers[0].sent[0].id, "done");
    expect(yield* Fiber.join(f1)).toEqual({ result: "done", generation: 1 });
    expect(workers[0].terminated).toBe(true);

    const stopped = yield* pool.state();
    expect(stopped.status).toBe("stopped");
    expect(stopped.workers[0].status).toBe("stopped");
  }).pipe(Effect.provide(layer));
});

it.effect(
  "crashes worker when heartbeat expires unless waking from suspend",
  () => {
    let waking = true;
    const { workers, layer } = makeHarness(
      { heartbeatTimeoutMs: 400, backoffMs: [50] },
      () => waking,
    );
    return Effect.gen(function* () {
      const pool = yield* WorkerPool;

      const f1 = yield* Effect.forkScoped(
        pool.submit({ kind: "scan", operation: "scan", payload: 1 }),
      );
      yield* adjust(0);
      workers[0].callbacks.onReady();
      yield* adjust(600);
      expect(workers[0].terminated).toBe(false);

      waking = false;
      yield* adjust(600);
      expect(workers[0].terminated).toBe(true);
      const res = yield* Effect.result(Fiber.join(f1));
      expect(res._tag).toBe("Failure");
    }).pipe(Effect.provide(layer));
  },
);
