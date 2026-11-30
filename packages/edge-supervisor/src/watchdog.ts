import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const intervalMs = 100;

export const DEFAULT_MAIN_LOOP_HOLD_LIMIT_MS = 30_000;

export type WatchdogClocks = {
  readonly wallMillis: Effect.Effect<number>;
  readonly awakeMillis: Effect.Effect<number>;
};

export type WatchdogOptions = {
  readonly holdLimitMs: number;
  exit(reason: string): void;
  readonly clocks?: WatchdogClocks;
};

const systemClocks: WatchdogClocks = {
  wallMillis: Clock.currentTimeMillis,
  awakeMillis: Effect.sync(() => performance.now()),
};

export class Watchdog extends Context.Service<
  Watchdog,
  { arm: Effect.Effect<void>; run: Effect.Effect<never> }
>()("@codecast/edge-supervisor/Watchdog") {
  static layer(options: WatchdogOptions) {
    const { wallMillis, awakeMillis } = options.clocks ?? systemClocks;
    const sample = Effect.fn("Watchdog.sample")(function* () {
      const wallBefore = yield* wallMillis;
      const awakeBefore = yield* awakeMillis;
      yield* Effect.sleep(intervalMs);
      const wallLate = (yield* wallMillis) - wallBefore - intervalMs;
      const awakeLate = (yield* awakeMillis) - awakeBefore - intervalMs;
      return Math.max(0, Math.min(wallLate, awakeLate));
    });
    return Layer.effect(
      Watchdog,
      Effect.gen(function* () {
        const armed = yield* Deferred.make<void>();
        const run = Effect.gen(function* () {
          yield* Deferred.await(armed);
          for (;;) {
            const holdMs = yield* sample();
            if (holdMs > options.holdLimitMs) {
              options.exit(
                `the main loop was held for ${Math.round(holdMs)}ms, past the ${options.holdLimitMs}ms limit`,
              );
              return yield* Effect.never;
            }
          }
        });
        return Watchdog.of({
          arm: Effect.asVoid(Deferred.succeed(armed, undefined)),
          run,
        });
      }),
    );
  }
}
