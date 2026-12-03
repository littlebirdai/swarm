import { makeFacade } from "@codecast/effect-kit/effect";
import * as Effect from "effect/Effect";
import {
  ExtRunner,
  RunnerClosedError,
  RunnerRequestError,
  type ExtRunnerOptions,
  type RunnerPoolLimits,
} from "./effect";
import type { RunnerHostAdapters, RunRequest, RunResult } from "./sandbox";

export type { CallerAccess } from "./capabilities";
export type { EntryKind } from "./protocol";
export {
  DEFAULT_RUNNER_LIMITS,
  RUNNER_LIMIT_CEILINGS,
  type RunnerExecutionPhase,
  type RunnerLimits,
  type RunnerTerminalPhase,
} from "./runner-state";
export {
  DEFAULT_RUNNER_POOL_LIMITS,
  type RunnerPoolLimits,
  type RunnerPoolStats,
} from "./effect";
export type {
  RunnerFetch,
  RunnerHostAdapters,
  RunRequest,
  RunResult,
} from "./sandbox";

export type ExtRunnerClientOptions = {
  readonly adapters?: RunnerHostAdapters;
  readonly pool?: Partial<RunnerPoolLimits>;
};

export class ExtRunnerError extends Error {
  readonly reason: "invalid_request" | "closed";
  constructor(reason: "invalid_request" | "closed", message: string) {
    super(message);
    this.name = "ExtRunnerError";
    this.reason = reason;
  }
}

export interface ExtRunnerClient {
  run(request: RunRequest, signal?: AbortSignal): Promise<RunResult>;
  live(): Promise<number>;
  close(): Promise<void>;
}

function toClientError(error: unknown): unknown {
  if (error instanceof RunnerRequestError)
    return new ExtRunnerError("invalid_request", error.reason);
  if (error instanceof RunnerClosedError)
    return new ExtRunnerError("closed", "Runner is closed");
  return error;
}

export function startExtRunner(
  options: ExtRunnerClientOptions = {},
): ExtRunnerClient {
  const layerOptions: ExtRunnerOptions = {
    adapters: options.adapters,
    pool: options.pool,
  };
  const facade = makeFacade(ExtRunner.layer(layerOptions));
  let closed = false;
  return {
    run: async (request, signal) => {
      if (closed) throw new ExtRunnerError("closed", "Runner is closed");
      try {
        return await facade.run(
          Effect.flatMap(ExtRunner, (runner) => runner.run(request)),
          signal,
        );
      } catch (error) {
        throw toClientError(error);
      }
    },
    live: async () => {
      if (closed) throw new ExtRunnerError("closed", "Runner is closed");
      try {
        return await facade.run(
          Effect.flatMap(ExtRunner, (runner) => runner.live()),
        );
      } catch (error) {
        throw toClientError(error);
      }
    },
    close: async () => {
      closed = true;
      await facade.dispose();
    },
  };
}
