import { expect, test } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Fiber from "effect/Fiber";
import { adjust } from "effect/testing/TestClock";
import {
  startWorkerPool,
  WorkerPoolClientError,
} from "../src/worker-pool-facade";
import {
  WorkerPool,
  WorkerPoolError,
  WorkerPoolLive,
  type WorkerPoolSubmitInput,
  type WorkerThreadFactory,
} from "../src/worker-pool";

const body = new SharedArrayBuffer(0);
const input: WorkerPoolSubmitInput = {
  kind: "scan",
  operation: "ping",
  body,
  bodyBytes: 0,
  requiresRedaction: false,
  timeoutMs: 1000,
};

const readyWorker = (
  accept: Parameters<WorkerThreadFactory>[2]["onMessage"],
  generation: number,
) => {
  accept({ type: "ready", generation });
  return (version: number) => accept({ type: "redactionAck", version });
};

it.effect(
  "a synchronous ready is registered before send and a deadline settles the owner",
  () =>
    Effect.gen(function* () {
      const sent = yield* Deferred.make<string>();
      let ended = 0;
      yield* Effect.gen(function* () {
        const pool = yield* WorkerPool;
        const job = yield* Effect.forkChild(
          Effect.result(pool.submit({ ...input, timeoutMs: 20 })),
        );
        expect(yield* Deferred.await(sent)).toBe("1.1");
        yield* adjust(20);
        expect(yield* Fiber.join(job)).toEqual(
          Result.fail(new WorkerPoolError({ reason: "deadline" })),
        );
        yield* pool.stop();
        expect(ended).toBe(1);
      }).pipe(
        Effect.provide(
          WorkerPoolLive({
            wallClock: () => 0,
            spawn(_slot, generation, callbacks) {
              return {
                push: readyWorker(callbacks.onMessage, generation),
                send: (job) => {
                  Deferred.doneUnsafe(sent, Effect.succeed(job.id));
                },
                cancel: () => {},
                terminate: () => {
                  ended++;
                },
              };
            },
          }),
        ),
      );
    }),
);

it.effect("submit rejects oversized payloads and incorrect byte counts", () =>
  Effect.gen(function* () {
    const pool = yield* WorkerPool;
    const tooLarge = Result.fail(
      new WorkerPoolError({ reason: "payload_too_large" }),
    );
    const largeBody = new SharedArrayBuffer(2);
    expect(
      yield* Effect.result(
        pool.submit({
          ...input,
          body: largeBody,
          bodyBytes: largeBody.byteLength,
        }),
      ),
    ).toEqual(tooLarge);
    expect(
      yield* Effect.result(pool.submit({ ...input, bodyBytes: 1 })),
    ).toEqual(tooLarge);
  }).pipe(
    Effect.provide(
      WorkerPoolLive({
        config: { maxFrameBytes: 1 },
        spawn() {
          throw new Error("invalid payload reached a worker");
        },
      }),
    ),
  ),
);

it.effect("drain waits for a cancelling job's acknowledgement", () =>
  Effect.gen(function* () {
    const sent = yield* Deferred.make<string>();
    const cancelled = yield* Deferred.make<string>();
    let notify!: Parameters<WorkerThreadFactory>[2]["onMessage"];
    yield* Effect.gen(function* () {
      const pool = yield* WorkerPool;
      const job = yield* Effect.forkChild(pool.submit(input));
      const id = yield* Deferred.await(sent);
      yield* Fiber.interrupt(job);
      expect(yield* Deferred.await(cancelled)).toBe(id);
      const drain = yield* Effect.forkChild(pool.drain(), {
        startImmediately: true,
      });
      notify({ type: "result", body, id, openCursors: 0 });
      yield* Effect.yieldNow;
      yield* adjust(1);
      expect((yield* pool.state()).status).toBe("draining");
      notify({ type: "cancelAck", id, openCursors: 0 });
      yield* Fiber.join(drain);
      expect((yield* pool.state()).status).toBe("stopped");
    }).pipe(
      Effect.provide(
        WorkerPoolLive({
          wallClock: () => 0,
          config: { maxInflightPerWorker: 1 },
          spawn(_slot, generation, callbacks) {
            notify = callbacks.onMessage;
            return {
              push: readyWorker(notify, generation),
              send: (job) => {
                Deferred.doneUnsafe(sent, Effect.succeed(job.id));
              },
              cancel: (id) => {
                Deferred.doneUnsafe(cancelled, Effect.succeed(id));
              },
              terminate: () => {},
            };
          },
        }),
      ),
    );
  }),
);

test("facade reports invalid deadlines, caller cancellation and closure", async () => {
  const sent = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const pool = await startWorkerPool({
    config: { maxInflightPerWorker: 1 },
    spawn(_slot, generation, callbacks) {
      return {
        push: readyWorker(callbacks.onMessage, generation),
        send: () => sent.resolve(),
        cancel: () => cancelled.resolve(),
        terminate: () => {},
      };
    },
  });
  try {
    await expect(pool.submit({ ...input, timeoutMs: 0 })).rejects.toEqual(
      new WorkerPoolClientError("invalid_deadline", "invalid_deadline"),
    );
    const early = new AbortController();
    early.abort();
    const expected = new WorkerPoolClientError("cancelled", "cancelled");
    await expect(pool.submit(input, early.signal)).rejects.toEqual(expected);
    const running = new AbortController();
    const first = pool
      .submit(input, running.signal)
      .catch((error: unknown) => error);
    await sent.promise;
    const queued = new AbortController();
    const second = pool
      .submit(input, queued.signal)
      .catch((error: unknown) => error);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect((await pool.state()).queue).toHaveLength(1);
    queued.abort();
    expect(await second).toEqual(expected);
    running.abort();
    expect(await first).toEqual(expected);
    await cancelled.promise;
  } finally {
    await pool.close();
  }
  await expect(pool.submit(input)).rejects.toEqual(
    new WorkerPoolClientError("unavailable", "unavailable"),
  );
});
