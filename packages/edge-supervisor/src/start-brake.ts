import {
  decideStart,
  MEMORY_BRAKE_DEFAULTS,
  type MemoryBrakeLimits,
  type MemoryBrakeSample,
  type StartAdmission,
  type StartDecision,
  type StartRequest,
} from "@codecast/machines/memory-brake";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

export const DEFAULT_START_BRAKE_RECHECK_MS = 15_000;

export type StartBrakeOptions = {
  readonly limits?: Partial<MemoryBrakeLimits>;
  readonly recheckMs?: number;
};

export type StartHoldRequest = {
  readonly urgent: boolean;
  readonly activeRuns: Effect.Effect<number>;
};

export type StartHoldOutcome = {
  readonly via: StartAdmission;
  readonly heldMs: number;
  readonly reason: string | null;
};

export class StartBrake extends Context.Service<
  StartBrake,
  {
    observe(sample: MemoryBrakeSample): Effect.Effect<void>;
    decide(request: StartRequest): Effect.Effect<StartDecision>;
    hold(request: StartHoldRequest): Effect.Effect<StartHoldOutcome>;
  }
>()("@codecast/edge-supervisor/StartBrake") {
  static layer(options: StartBrakeOptions = {}) {
    const limits: MemoryBrakeLimits = {
      ...MEMORY_BRAKE_DEFAULTS,
      ...options.limits,
    };
    const recheckMs = options.recheckMs ?? DEFAULT_START_BRAKE_RECHECK_MS;
    const keepMs = limits.windowMs + limits.staleMs;
    return Layer.effect(
      StartBrake,
      Effect.gen(function* () {
        const samples = yield* Ref.make<readonly MemoryBrakeSample[]>([]);
        const observe = Effect.fn("StartBrake.observe")(function* (
          sample: MemoryBrakeSample,
        ) {
          const now = yield* Clock.currentTimeMillis;
          yield* Ref.update(samples, (kept) =>
            [...kept, sample].filter((s) => now - s.at <= keepMs),
          );
        });
        const decide = Effect.fn("StartBrake.decide")(function* (
          request: StartRequest,
        ) {
          const now = yield* Clock.currentTimeMillis;
          return decideStart(yield* Ref.get(samples), request, now, limits);
        });
        const hold = Effect.fn("StartBrake.hold")(function* (
          request: StartHoldRequest,
        ) {
          const heldSince = yield* Clock.currentTimeMillis;
          for (;;) {
            const activeRuns = yield* request.activeRuns;
            const decision = yield* decide({
              urgent: request.urgent,
              activeRuns,
              heldSince,
            });
            const now = yield* Clock.currentTimeMillis;
            if (decision.admit)
              return {
                via: decision.via,
                heldMs: now - heldSince,
                reason: decision.reason,
              };
            yield* Effect.sleep(
              Math.max(1, Math.min(recheckMs, decision.releaseAt - now)),
            );
          }
        });
        return StartBrake.of({ observe, decide, hold });
      }),
    );
  }
}
