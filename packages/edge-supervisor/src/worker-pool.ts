import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import {
  createInitialWorkerPoolState,
  transitionWorkerPool,
} from "./worker-pool-state";
import {
  DEFAULT_WORKER_POOL_CONFIG,
  type PoolJob,
  type VersionEvent,
  type WorkerIdentity,
  type WorkerMessage,
  type WorkerPoolAction,
  type WorkerPoolConfig,
  type WorkerPoolEvent,
  type WorkerPoolState,
} from "./worker-pool-types";

export class WorkerPoolError extends Data.TaggedError("WorkerPoolError")<{
  reason: string;
}> {}

export type WorkerThreadCallbacks = {
  onMessage(message: WorkerMessage): void;
  onFault(reason: string, counted?: boolean): void;
};

export type WorkerThreadHandle = {
  send(job: PoolJob, budgetMs: number): void;
  cancel(id: string): void;
  push(version: number, snapshot: SharedArrayBuffer): void;
  terminate(): void;
};
export type WorkerThreadFactory = (
  slot: number,
  generation: number,
  callbacks: WorkerThreadCallbacks,
) => WorkerThreadHandle;

export type WorkerPoolSubmitInput = {
  kind: string;
  operation: string;
  body: SharedArrayBuffer;
  bodyBytes: number;
  requiresRedaction: boolean;
  timeoutMs: number;
  pin?: WorkerIdentity;
};

export type WorkerPoolSubmitResult = WorkerIdentity & {
  body: SharedArrayBuffer;
};

export type WorkerPoolOptions = {
  spawn: WorkerThreadFactory;
  config?: Partial<WorkerPoolConfig>;
  incarnation?: number;
  generationAllocator?: { peek(): number; use(generation: number): void };
  poolVersion?: number;
  lastGoodVersion?: number;
  lastGoodSnapshot?: SharedArrayBuffer;
  onFault?: (reason: string) => void;
  wallClock?: () => number;
};

export class WorkerPool extends Context.Service<
  WorkerPool,
  {
    submit(
      input: WorkerPoolSubmitInput,
    ): Effect.Effect<WorkerPoolSubmitResult, WorkerPoolError>;
    state(): Effect.Effect<WorkerPoolState>;
    pushVersion(event: VersionEvent): void;
    drain(): Effect.Effect<void>;
    stop(): Effect.Effect<void>;
  }
>()("@codecast/edge-supervisor/WorkerPool") {}

const monotonicMillis = Effect.map(
  Clock.monotonicTimeNanos,
  (nanos) => Number(nanos) / 1e6,
);

export function WorkerPoolLive(options: WorkerPoolOptions) {
  const config = { ...DEFAULT_WORKER_POOL_CONFIG, ...options.config };
  return Layer.effect(
    WorkerPool,
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const wall = options.wallClock ?? Date.now;
      const mailbox = yield* Queue.unbounded<WorkerPoolEvent>();
      const stopped = yield* Deferred.make<void>();
      const enqueue = (event: WorkerPoolEvent) => {
        Queue.offerUnsafe(mailbox, event);
      };
      const incarnation = options.incarnation ?? 1;
      let state = createInitialWorkerPoolState(
        config,
        incarnation,
        options.poolVersion,
        options.lastGoodVersion,
        options.lastGoodSnapshot,
      );
      let sequence = 0;
      let generation = 0;
      const allocator = options.generationAllocator ?? {
        peek: () => generation + 1,
        use: (current: number) => {
          generation = current;
        },
      };
      const pending = new Map<
        string,
        Deferred.Deferred<WorkerPoolSubmitResult, WorkerPoolError>
      >();
      const handles = new Map<number, WorkerThreadHandle>();
      const timers = new Map<string, Fiber.Fiber<void>>();

      const disarm = Effect.fn("WorkerPool.disarm")(function* (key: string) {
        const timer = timers.get(key);
        timers.delete(key);
        if (timer) yield* Fiber.interrupt(timer);
      });

      const execute = Effect.fn("WorkerPool.execute")(function* (
        action: WorkerPoolAction,
      ) {
        switch (action.type) {
          case "arm": {
            yield* disarm(action.key);
            const timer = yield* Effect.forkIn(
              Effect.interruptible(
                Effect.andThen(
                  Effect.sleep(action.delayMs),
                  Effect.sync(() => enqueue(action.event)),
                ),
              ),
              scope,
            );
            timers.set(action.key, timer);
            return;
          }
          case "disarm":
            yield* disarm(action.key);
            return;
          case "fault":
            options.onFault?.(action.reason);
            return;
          case "resolve":
          case "reject": {
            const waiter = pending.get(action.id);
            pending.delete(action.id);
            if (!waiter) return;
            if (action.type === "resolve") {
              yield* Deferred.succeed(waiter, {
                incarnation,
                generation: action.generation,
                body: action.body,
              });
            } else {
              yield* Deferred.fail(
                waiter,
                new WorkerPoolError({ reason: action.reason }),
              );
            }
            return;
          }
          default: {
            const { slot, generation } = action;
            const fault = (reason: string, counted = false) =>
              enqueue({
                type: "fault",
                slot,
                generation,
                incarnation,
                reason,
                counted,
              });
            try {
              if (action.type === "spawn") {
                const handle = options.spawn(slot, generation, {
                  onMessage: (message) =>
                    enqueue({
                      type: "message",
                      slot,
                      generation,
                      incarnation,
                      message,
                    }),
                  onFault: fault,
                });
                handles.set(slot, handle);
              } else if (action.type === "terminate") {
                const handle = handles.get(slot);
                handles.delete(slot);
                handle?.terminate();
              } else if (action.type === "send") {
                handles.get(slot)?.send(action.job, action.budgetMs);
              } else if (action.type === "cancel") {
                handles.get(slot)?.cancel(action.id);
              } else if (action.type === "push") {
                handles.get(slot)?.push(action.version, action.snapshot);
              }
            } catch {
              if (action.type !== "terminate")
                fault(`worker ${action.type} failed`, true);
            }
          }
        }
      });

      const apply = Effect.fn("WorkerPool.apply")(function* (
        event: WorkerPoolEvent,
      ) {
        const now = yield* monotonicMillis;
        const next = transitionWorkerPool(
          state,
          event,
          config,
          now,
          allocator.peek(),
          wall(),
        );
        for (const action of next.actions)
          if (action.type === "spawn") allocator.use(action.generation);
        state = next.state;
        for (const action of next.actions) yield* execute(action);
        if (state.status === "stopped")
          yield* Deferred.succeed(stopped, undefined);
      }, Effect.uninterruptible);

      yield* apply({ type: "start" });
      yield* Scope.addFinalizer(scope, apply({ type: "stop" }));
      yield* Effect.forkIn(
        Effect.forever(Effect.flatMap(Queue.take(mailbox), apply)),
        scope,
      );
      enqueue({ type: "sweep", wall: wall() });
      yield* Effect.forkIn(
        Effect.forever(
          Effect.andThen(
            Effect.sleep(config.heartbeatIntervalMs),
            Effect.sync(() => {
              if (state.status !== "stopped")
                enqueue({ type: "sweep", wall: wall() });
            }),
          ),
        ),
        scope,
      );

      const submit = Effect.fn("WorkerPool.submit")(function* (
        input: WorkerPoolSubmitInput,
      ) {
        if (
          !Number.isInteger(input.timeoutMs) ||
          input.timeoutMs < 1 ||
          input.timeoutMs > config.maxDeadlineMs
        )
          return yield* new WorkerPoolError({ reason: "invalid_deadline" });
        if (
          input.bodyBytes !== input.body.byteLength ||
          input.bodyBytes > config.maxFrameBytes
        )
          return yield* new WorkerPoolError({ reason: "payload_too_large" });
        const now = yield* monotonicMillis;
        const id = `${incarnation}.${++sequence}`;
        const waiter = yield* Deferred.make<
          WorkerPoolSubmitResult,
          WorkerPoolError
        >();
        pending.set(id, waiter);
        enqueue({
          type: "submit",
          job: {
            ...input,
            id,
            deadlineMs: now + input.timeoutMs,
            requiredRedactionVersion: 0,
            cancelling: false,
          },
        });
        return yield* Deferred.await(waiter).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => enqueue({ type: "cancel", id })),
          ),
        );
      });

      const stateOf = Effect.fn("WorkerPool.state")(() =>
        Effect.sync(() => structuredClone(state)),
      );
      const drain = Effect.fn("WorkerPool.drain")(function* () {
        enqueue({ type: "drain" });
        yield* Deferred.await(stopped);
      });
      const stop = Effect.fn("WorkerPool.stop")(function* () {
        enqueue({ type: "stop" });
        yield* Deferred.await(stopped);
      });
      return WorkerPool.of({
        submit,
        state: stateOf,
        pushVersion: enqueue,
        drain,
        stop,
      });
    }),
  );
}
