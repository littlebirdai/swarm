import { makeFacade } from "@codecast/effect-kit/effect";
import * as Effect from "effect/Effect";
import {
  WorkerPool,
  WorkerPoolError,
  WorkerPoolLive,
  type WorkerPoolOptions,
  type WorkerPoolSubmitInput,
  type WorkerPoolSubmitResult,
  type WorkerThreadCallbacks,
  type WorkerThreadFactory,
  type WorkerThreadHandle,
} from "./worker-pool";
import {
  DEFAULT_WORKER_POOL_CONFIG,
  type VersionEvent,
  type WorkerMessage,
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
  type VersionEvent,
  type WorkerMessage,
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
  pushVersion(event: VersionEvent): void;
  drain(): Promise<void>;
  close(): Promise<void>;
}

function toClientError(error: unknown): Error {
  if (error instanceof WorkerPoolError)
    return new WorkerPoolClientError(error.reason, error.reason);
  return error instanceof Error
    ? error
    : new WorkerPoolClientError("unavailable", "worker pool unavailable");
}

export async function startWorkerPool(
  options: WorkerPoolOptions,
  signal?: AbortSignal,
): Promise<WorkerPoolFacade> {
  const facade = makeFacade(WorkerPoolLive(options));
  let pool;
  try {
    pool = await facade.run(WorkerPool, signal);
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
    pushVersion: pool.pushVersion,
    submit: async (input, callerSignal) => {
      if (closing)
        throw new WorkerPoolClientError("unavailable", "unavailable");
      if (callerSignal?.aborted)
        throw new WorkerPoolClientError("cancelled", "cancelled");
      try {
        return await facade.run(
          Effect.flatMap(WorkerPool, (pool) => pool.submit(input)),
          runSignal(callerSignal),
        );
      } catch (error) {
        if (callerSignal?.aborted)
          throw new WorkerPoolClientError("cancelled", "cancelled");
        if (lifetime.signal.aborted)
          throw new WorkerPoolClientError("unavailable", "unavailable");
        throw toClientError(error);
      }
    },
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
      return (closing ??= facade.run(pool.stop()).finally(async () => {
        lifetime.abort();
        await facade.dispose();
      }));
    },
  };
}
