import {
  decideStart,
  MEMORY_BRAKE_DEFAULTS,
  type MemoryBrakeLimits,
  type MemoryBrakeSample,
  type StartDecision,
  type StartRequest,
} from "@codecast/machines/memory-brake";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

export type StartBrakeOptions = {
  readonly limits?: Partial<MemoryBrakeLimits>;
};

export class StartBrake extends Context.Service<
  StartBrake,
  {
    observe(sample: MemoryBrakeSample): Effect.Effect<void>;
    decide(request: StartRequest): Effect.Effect<StartDecision>;
  }
>()("@codecast/edge-supervisor/StartBrake") {
  static layer(options: StartBrakeOptions = {}) {
    const limits: MemoryBrakeLimits = {
      ...MEMORY_BRAKE_DEFAULTS,
      ...options.limits,
    };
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
        return StartBrake.of({ observe, decide });
      }),
    );
  }
}
