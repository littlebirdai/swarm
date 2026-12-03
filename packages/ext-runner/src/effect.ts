import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ENTRY_KINDS } from "./protocol";
import {
  runSandboxed,
  type RunnerHostAdapters,
  type RunRequest,
  type RunResult,
} from "./sandbox";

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
  sandboxSpawnSpec,
  type RunnerFetch,
  type RunnerHostAdapters,
  type RunRequest,
  type RunResult,
  type SandboxSpawnSpec,
} from "./sandbox";

export class RunnerRequestError extends Data.TaggedError("RunnerRequestError")<{
  readonly reason: string;
}> {}

export class RunnerClosedError extends Data.TaggedError(
  "RunnerClosedError",
)<{}> {}

export type ExtRunnerOptions = {
  readonly adapters?: RunnerHostAdapters;
};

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
  }
>()("@codecast/ext-runner/ExtRunner") {
  static layer(options: ExtRunnerOptions = {}) {
    return Layer.effect(
      ExtRunner,
      Effect.gen(function* () {
        const adapters = options.adapters ?? {};
        const running = new Set<() => void>();
        let closed = false;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            closed = true;
            for (const cancel of [...running]) cancel();
            running.clear();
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
          return yield* runSandboxed(
            request,
            { ...adapters, ...overrides },
            track,
          );
        });
        const live = Effect.fn("ExtRunner.live")(function* () {
          return running.size;
        });
        return ExtRunner.of({ run, live });
      }),
    );
  }
}
