import { makeFacade } from "@codecast/effect-kit/effect";
import * as Effect from "effect/Effect";
import {
  WorkerPool,
  WorkerPoolCancelledError,
  WorkerPoolLive,
  WorkerPoolOperationError,
  WorkerPoolQueueFullError,
  WorkerPoolUnavailableError,
  type WorkerPoolOptions,
  type WorkerPoolSubmitInput,
  type WorkerPoolSubmitResult,
  type WorkerThreadCallbacks,
  type WorkerThreadFactory,
  type WorkerThreadHandle,
} from "./worker-pool";
import {
  DEFAULT_WORKER_POOL_CONFIG,
  type PoolJob,
  type PoolStatus,
  type WorkerPoolConfig,
  type WorkerPoolFailureReason,
  type WorkerPoolState,
  type WorkerSlotState,
  type WorkerSlotStatus,
} from "./worker-pool-types";

export {
  DEFAULT_WORKER_POOL_CONFIG,
  type PoolJob,
  type PoolStatus,
  type WorkerPoolConfig,
  type WorkerPoolFailureReason,
  type WorkerPoolOptions,
  type WorkerPoolState,
  type WorkerPoolSubmitInput,
  type WorkerPoolSubmitResult,
  type WorkerSlotState,
  type WorkerSlotStatus,
  type WorkerThreadCallbacks,
  type WorkerThreadFactory,
  type WorkerThreadHandle,
};

export class WorkerPoolClientError extends Error {
  readonly reason: WorkerPoolFailureReason;
  constructor(reason: WorkerPoolFailureReason, message: string) {
    super(message);
    this.name = "WorkerPoolClientError";
    this.reason = reason;
  }
}

export interface WorkerPoolFacade {
  submit(
    input: WorkerPoolSubmitInput,
    signal?: AbortSignal,
  ): Promise<WorkerPoolSubmitResult>;
  state(): Promise<WorkerPoolState>;
  drain(): Promise<void>;
  close(): Promise<void>;
}

function toClientError(error: unknown): Error {
  if (error instanceof WorkerPoolCancelledError) {
    return new WorkerPoolClientError("cancelled", error.message);
  }
  if (error instanceof WorkerPoolOperationError) {
    return new WorkerPoolClientError("operation_failed", error.message);
  }
  if (error instanceof WorkerPoolQueueFullError) {
    return new WorkerPoolClientError("queue_full", error.message);
  }
  if (error instanceof WorkerPoolUnavailableError) {
    return new WorkerPoolClientError("unavailable", error.message);
  }
  return error instanceof Error
    ? error
    : new WorkerPoolClientError("unavailable", "worker pool unavailable");
}

export async function startWorkerPool(
  options: WorkerPoolOptions,
  signal?: AbortSignal,
): Promise<WorkerPoolFacade> {
  const facade = makeFacade(WorkerPoolLive(options));
  try {
    await facade.run(Effect.asVoid(WorkerPool), signal);
  } catch (error) {
    await facade.dispose();
    throw error;
  }
  const lifetime = new AbortController();
  let closing: Promise<void> | undefined;
  const runSignal = (callerSignal?: AbortSignal) =>
    callerSignal
      ? AbortSignal.any([callerSignal, lifetime.signal])
      : lifetime.signal;
  return {
    submit: (input, callerSignal) =>
      facade
        .run(
          Effect.flatMap(WorkerPool, (pool) => pool.submit(input)),
          runSignal(callerSignal),
        )
        .catch((error) => {
          throw toClientError(error);
        }),
    state: () =>
      facade.run(
        Effect.flatMap(WorkerPool, (pool) => pool.state()),
        lifetime.signal,
      ),
    drain: () =>
      facade.run(
        Effect.flatMap(WorkerPool, (pool) => pool.drain()),
        lifetime.signal,
      ),
    close: () => {
      lifetime.abort();
      return (closing ??= facade.dispose());
    },
  };
}
