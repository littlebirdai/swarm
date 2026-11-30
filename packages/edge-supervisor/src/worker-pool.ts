import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import {
  createInitialWorkerPoolState,
  DEFAULT_WORKER_POOL_CONFIG,
  transitionWorkerPool,
  type PoolJob,
  type WorkerPoolAction,
  type WorkerPoolConfig,
  type WorkerPoolEvent,
  type WorkerPoolFailureReason,
  type WorkerPoolState,
} from "./worker-pool-state";

export class WorkerPoolUnavailableError extends Data.TaggedError(
  "WorkerPoolUnavailableError",
)<{ readonly message: string }> {}

export class WorkerPoolQueueFullError extends Data.TaggedError(
  "WorkerPoolQueueFullError",
)<{ readonly message: string }> {}

export class WorkerPoolOperationError extends Data.TaggedError(
  "WorkerPoolOperationError",
)<{ readonly message: string }> {}

export class WorkerPoolCancelledError extends Data.TaggedError(
  "WorkerPoolCancelledError",
)<{ readonly message: string }> {}

export type WorkerPoolError =
  | WorkerPoolUnavailableError
  | WorkerPoolQueueFullError
  | WorkerPoolOperationError
  | WorkerPoolCancelledError;

export type WorkerThreadCallbacks = {
  onReady(): void;
  onHeartbeat(): void;
  onResult(jobId: string, result: unknown): void;
  onError(jobId: string, error: string): void;
  onCrash(reason: string): void;
};

export type WorkerThreadHandle = {
  send(job: PoolJob): void;
  cancel(jobId: string): void;
  terminate(): void;
};

export type WorkerThreadFactory = (
  slot: number,
  generation: number,
  callbacks: WorkerThreadCallbacks,
) => WorkerThreadHandle;

export type WorkerPoolSubmitInput = {
  readonly kind: string;
  readonly operation: string;
  readonly payload: unknown;
  readonly timeoutMs?: number;
  readonly pinnedGeneration?: number;
  readonly retryable?: boolean;
  readonly maxAttempts?: number;
};

export type WorkerPoolSubmitResult = {
  readonly result: unknown;
  readonly generation: number;
};

export type WorkerPoolOptions = {
  readonly spawn: WorkerThreadFactory;
  readonly config?: Partial<WorkerPoolConfig>;
  readonly isWaking?: () => boolean;
};

export class WorkerPool extends Context.Service<
  WorkerPool,
  {
    submit(
      input: WorkerPoolSubmitInput,
    ): Effect.Effect<WorkerPoolSubmitResult, WorkerPoolError>;
    state(): Effect.Effect<WorkerPoolState>;
    drain(): Effect.Effect<void>;
    stop(): Effect.Effect<void>;
  }
>()("@codecast/edge-supervisor/WorkerPool") {}

function toPoolError(
  reason: WorkerPoolFailureReason,
  message: string,
): WorkerPoolError {
  switch (reason) {
    case "queue_full":
      return new WorkerPoolQueueFullError({ message });
    case "cancelled":
      return new WorkerPoolCancelledError({ message });
    case "operation_failed":
      return new WorkerPoolOperationError({ message });
    case "deadline":
    case "unavailable":
      return new WorkerPoolUnavailableError({ message });
  }
}

const monotonicMillis = Effect.map(
  Clock.monotonicTimeNanos,
  (nanos) => Number(nanos) / 1e6,
);

type PendingEntry = {
  readonly deferred: Deferred.Deferred<WorkerPoolSubmitResult, WorkerPoolError>;
  timerFiber?: Fiber.Fiber<void>;
};

export function WorkerPoolLive(options: WorkerPoolOptions) {
  const config: WorkerPoolConfig = {
    ...DEFAULT_WORKER_POOL_CONFIG,
    ...options.config,
  };
  return Layer.effect(
    WorkerPool,
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const services = yield* Effect.context<never>();
      const stateRef = yield* Ref.make(createInitialWorkerPoolState(config));
      const pending = new Map<string, PendingEntry>();
      const handles = new Map<
        number,
        { generation: number; handle: WorkerThreadHandle }
      >();
      let sequence = 0;

      const runFork = (effect: Effect.Effect<void>) =>
        Effect.runForkWith(services)(effect);

      const settlePending = (
        jobId: string,
        fn: (
          deferred: Deferred.Deferred<WorkerPoolSubmitResult, WorkerPoolError>,
        ) => Effect.Effect<boolean>,
      ) =>
        Effect.gen(function* () {
          const entry = pending.get(jobId);
          if (!entry) return;
          pending.delete(jobId);
          if (entry.timerFiber) {
            yield* Fiber.interrupt(entry.timerFiber);
          }
          yield* fn(entry.deferred);
        });

      const applyEvent = (event: WorkerPoolEvent): Effect.Effect<void> =>
        Effect.gen(function* () {
          const actions = yield* Ref.modify(stateRef, (current) => {
            const next = transitionWorkerPool(current, event, config);
            return [next.actions, next.state] as const;
          });
          for (const action of actions) {
            yield* executeAction(action);
          }
        });

      const dispatchFromCallback = (event: WorkerPoolEvent) => {
        runFork(applyEvent(event));
      };

      const executeAction = (action: WorkerPoolAction): Effect.Effect<void> => {
        switch (action.type) {
          case "spawnWorker":
            return Effect.gen(function* () {
              const { slot, generation } = action;
              try {
                const handle = options.spawn(slot, generation, {
                  onReady: () => {
                    runFork(
                      Effect.flatMap(monotonicMillis, (nowMs) =>
                        applyEvent({
                          type: "workerReady",
                          slot,
                          generation,
                          nowMs,
                        }),
                      ),
                    );
                  },
                  onHeartbeat: () => {
                    runFork(
                      Effect.flatMap(monotonicMillis, (nowMs) =>
                        applyEvent({
                          type: "workerHeartbeat",
                          slot,
                          generation,
                          nowMs,
                        }),
                      ),
                    );
                  },
                  onResult: (jobId, result) => {
                    dispatchFromCallback({
                      type: "jobCompleted",
                      slot,
                      generation,
                      jobId,
                      ok: true,
                      result,
                    });
                  },
                  onError: (jobId, error) => {
                    dispatchFromCallback({
                      type: "jobCompleted",
                      slot,
                      generation,
                      jobId,
                      ok: false,
                      error,
                    });
                  },
                  onCrash: (reason) => {
                    runFork(
                      Effect.flatMap(monotonicMillis, (nowMs) =>
                        applyEvent({
                          type: "workerCrashed",
                          slot,
                          generation,
                          reason,
                          nowMs,
                          waking: options.isWaking?.() ?? false,
                        }),
                      ),
                    );
                  },
                });
                handles.set(slot, { generation, handle });
              } catch (error) {
                const nowMs = yield* monotonicMillis;
                yield* applyEvent({
                  type: "workerCrashed",
                  slot,
                  generation,
                  reason:
                    error instanceof Error
                      ? error.message
                      : "worker launch failed",
                  nowMs,
                  waking: options.isWaking?.() ?? false,
                });
              }
            });

          case "terminateWorker":
            return Effect.sync(() => {
              const entry = handles.get(action.slot);
              if (entry && entry.generation === action.generation) {
                handles.delete(action.slot);
                try {
                  entry.handle.terminate();
                } catch {}
              }
            });

          case "sendJob":
            return Effect.gen(function* () {
              const entry = handles.get(action.slot);
              if (!entry || entry.generation !== action.generation) return;
              try {
                entry.handle.send(action.job);
              } catch (error) {
                const nowMs = yield* monotonicMillis;
                yield* applyEvent({
                  type: "workerCrashed",
                  slot: action.slot,
                  generation: action.generation,
                  reason:
                    error instanceof Error
                      ? error.message
                      : "worker send failed",
                  nowMs,
                  waking: options.isWaking?.() ?? false,
                });
              }
            });

          case "cancelJob":
            return Effect.sync(() => {
              const entry = handles.get(action.slot);
              if (entry && entry.generation === action.generation) {
                try {
                  entry.handle.cancel(action.jobId);
                } catch {}
              }
            });

          case "resolveJob":
            return settlePending(action.jobId, (deferred) =>
              Deferred.succeed(deferred, {
                result: action.result,
                generation: action.generation,
              }),
            );

          case "rejectJob":
            return settlePending(action.jobId, (deferred) =>
              Deferred.fail(
                deferred,
                toPoolError(action.reason, action.message),
              ),
            );

          case "scheduleRestart":
            return Effect.asVoid(
              Effect.forkIn(
                Effect.gen(function* () {
                  if (action.delayMs > 0) {
                    yield* Effect.sleep(action.delayMs);
                  }
                  const nowMs = yield* monotonicMillis;
                  yield* applyEvent({
                    type: "restartDue",
                    slot: action.slot,
                    nowMs,
                  });
                }),
                scope,
              ),
            );
        }
      };

      const heartbeatIntervalMs = Math.max(
        100,
        Math.min(1_000, Math.floor(config.heartbeatTimeoutMs / 4)),
      );
      yield* Effect.forkIn(
        Effect.forever(
          Effect.gen(function* () {
            yield* Effect.sleep(heartbeatIntervalMs);
            const current = yield* Ref.get(stateRef);
            if (current.status === "stopped") return;
            if (options.isWaking?.()) return;
            const nowMs = yield* monotonicMillis;
            for (const worker of current.workers) {
              if (
                (worker.status === "starting" ||
                  worker.status === "ready" ||
                  worker.status === "busy" ||
                  worker.status === "draining") &&
                nowMs - worker.lastHeartbeatMs > config.heartbeatTimeoutMs
              ) {
                yield* applyEvent({
                  type: "workerCrashed",
                  slot: worker.slot,
                  generation: worker.generation,
                  reason: "worker heartbeat expired",
                  nowMs,
                  waking: false,
                });
              }
            }
          }),
        ),
        scope,
      );

      yield* Scope.addFinalizer(scope, applyEvent({ type: "stop" }));

      const submit = Effect.fn("WorkerPool.submit")(function* (
        input: WorkerPoolSubmitInput,
      ) {
        const timeoutMs = input.timeoutMs ?? 5_000;
        if (
          !Number.isFinite(timeoutMs) ||
          timeoutMs <= 0 ||
          timeoutMs > 60_000
        ) {
          return yield* new WorkerPoolOperationError({
            message: "invalid worker deadline",
          });
        }
        const nowMs = yield* monotonicMillis;
        const jobId = `job_${++sequence}`;
        const deferred = yield* Deferred.make<
          WorkerPoolSubmitResult,
          WorkerPoolError
        >();
        const entry: PendingEntry = { deferred };
        pending.set(jobId, entry);

        const job: PoolJob = {
          id: jobId,
          kind: input.kind,
          operation: input.operation,
          payload: input.payload,
          deadlineMs: nowMs + timeoutMs,
          pinnedGeneration: input.pinnedGeneration,
          retryable: input.retryable ?? false,
          attempts: 0,
          maxAttempts: input.maxAttempts ?? 1,
        };

        entry.timerFiber = yield* Effect.forkIn(
          Effect.gen(function* () {
            yield* Effect.sleep(timeoutMs);
            const expiredAt = yield* monotonicMillis;
            yield* applyEvent({
              type: "jobTimedOut",
              jobId,
              nowMs: expiredAt,
            });
          }),
          scope,
        );

        yield* applyEvent({ type: "submit", job, nowMs });

        return yield* Deferred.await(deferred).pipe(
          Effect.onInterrupt(() => applyEvent({ type: "jobCancelled", jobId })),
        );
      });

      const state = Effect.fn("WorkerPool.state")(function* () {
        return yield* Ref.get(stateRef);
      });

      const drain = Effect.fn("WorkerPool.drain")(function* () {
        yield* applyEvent({ type: "drain" });
      });

      const stop = Effect.fn("WorkerPool.stop")(function* () {
        yield* applyEvent({ type: "stop" });
      });

      return WorkerPool.of({ submit, state, drain, stop });
    }),
  );
}
