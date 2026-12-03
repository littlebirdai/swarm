import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import { ENTRY_KINDS } from "./protocol";
import {
  runSandboxed,
  type RunnerHostAdapters,
  type RunRequest,
  type RunResult,
} from "./sandbox";
import { makeWorkerPool, sandboxSpawnSpec } from "./worker-pool";

export {
  checkCollection,
  checkEvent,
  checkNet,
  checkSecret,
  checkSessions,
  formatServerCapability,
  GrantSet,
  parseServerCapability,
  type CallerAccess,
  type CapabilityCheck,
  type NetCheck,
  type ServerCapability,
} from "./capabilities";
export { ENTRY_KINDS, type EntryKind } from "./protocol";
export {
  DEFAULT_RUNNER_LIMITS,
  initialRunnerExecution,
  isRunnerTerminal,
  resolveRunnerLimits,
  RUNNER_EXECUTION_EVENT_TYPES,
  RUNNER_EXECUTION_PHASES,
  RUNNER_LIMIT_CEILINGS,
  transitionRunnerExecution,
  type RunnerExecutionEvent,
  type RunnerExecutionEventType,
  type RunnerExecutionPhase,
  type RunnerExecutionState,
  type RunnerLimits,
  type RunnerTerminalPhase,
  type RunnerTransition,
} from "./runner-state";
export {
  type RunnerFetch,
  type RunnerHostAdapters,
  type RunRequest,
  type RunResult,
} from "./sandbox";
export { sandboxSpawnSpec, type SandboxSpawnSpec } from "./worker-pool";

export class RunnerRequestError extends Data.TaggedError("RunnerRequestError")<{
  readonly reason: string;
}> {}

export class RunnerClosedError extends Data.TaggedError(
  "RunnerClosedError",
)<{}> {}

export type RunnerPoolLimits = {
  readonly maxConcurrency: number;
  readonly maxRunsPerWorker: number;
};

export const DEFAULT_RUNNER_POOL_LIMITS: RunnerPoolLimits = {
  maxConcurrency: 8,
  maxRunsPerWorker: 64,
};

export type RunnerPoolStats = {
  readonly running: number;
  readonly queued: number;
  readonly idleWorkers: number;
  readonly workerPids: readonly number[];
  readonly spawnedWorkers: number;
};

export type ExtRunnerOptions = {
  readonly adapters?: RunnerHostAdapters;
  readonly pool?: Partial<RunnerPoolLimits>;
};

function resolvePoolLimits(
  requested: Partial<RunnerPoolLimits> = {},
): RunnerPoolLimits {
  const pick = (key: keyof RunnerPoolLimits) => {
    const value = requested[key];
    return typeof value === "number" && Number.isInteger(value) && value >= 1
      ? value
      : DEFAULT_RUNNER_POOL_LIMITS[key];
  };
  return {
    maxConcurrency: pick("maxConcurrency"),
    maxRunsPerWorker: pick("maxRunsPerWorker"),
  };
}

function validate(request: RunRequest): string | undefined {
  if (!ENTRY_KINDS.includes(request.entry.kind))
    return `Unknown entry kind ${String(request.entry.kind)}`;
  if (!request.entry.name) return "Entry name is required";
  if (typeof request.source !== "string" || !request.source.trim())
    return "Extension source is required";
  if (!Number.isFinite(request.now)) return "A host timestamp is required";
  try {
    JSON.stringify(request.payload ?? null);
  } catch {
    return "Payload must be JSON";
  }
  return undefined;
}

export class ExtRunner extends Context.Service<
  ExtRunner,
  {
    run(
      request: RunRequest,
      overrides?: RunnerHostAdapters,
    ): Effect.Effect<RunResult, RunnerRequestError | RunnerClosedError>;
    live(): Effect.Effect<number>;
    stats(): Effect.Effect<RunnerPoolStats>;
  }
>()("@codecast/ext-runner/ExtRunner") {
  static layer(options: ExtRunnerOptions = {}) {
    return Layer.effect(
      ExtRunner,
      Effect.gen(function* () {
        const adapters = options.adapters ?? {};
        const limits = resolvePoolLimits(options.pool);
        const pool = makeWorkerPool({
          spec: sandboxSpawnSpec(),
          maxRunsPerWorker: limits.maxRunsPerWorker,
        });
        const permits = yield* Semaphore.make(limits.maxConcurrency);
        const running = new Set<() => void>();
        let queued = 0;
        let closed = false;
        yield* Effect.addFinalizer(() =>
          Effect.suspend(() => {
            closed = true;
            for (const cancel of [...running]) cancel();
            running.clear();
            return Effect.promise(() => pool.close());
          }),
        );
        const track = (cancel: () => void) => {
          running.add(cancel);
          return () => {
            running.delete(cancel);
          };
        };
        const run = Effect.fn("ExtRunner.run")(function* (
          request: RunRequest,
          overrides: RunnerHostAdapters = {},
        ) {
          if (closed) return yield* new RunnerClosedError();
          const problem = validate(request);
          if (problem !== undefined)
            return yield* new RunnerRequestError({ reason: problem });
          queued += 1;
          let waiting = true;
          const leaveQueue = () => {
            if (!waiting) return;
            waiting = false;
            queued -= 1;
          };
          const merged = { ...adapters, ...overrides };
          return yield* permits
            .withPermits(1)(
              Effect.suspend(() => {
                leaveQueue();
                if (closed) return Effect.fail(new RunnerClosedError());
                return runSandboxed(request, merged, track, pool);
              }),
            )
            .pipe(Effect.ensuring(Effect.sync(leaveQueue)));
        });
        const live = Effect.fn("ExtRunner.live")(function* () {
          return running.size;
        });
        const stats = Effect.fn("ExtRunner.stats")(function* () {
          return { running: running.size, queued, ...pool.stats() };
        });
        return ExtRunner.of({ run, live, stats });
      }),
    );
  }
}
