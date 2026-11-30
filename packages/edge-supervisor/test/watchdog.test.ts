import { expect } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { adjust } from "effect/testing/TestClock";
import { Watchdog } from "../src/effect";

function watch() {
  return Effect.gen(function* () {
    const exits: string[] = [];
    const gaps = { heldMs: 0, sleptMs: 0 };
    const testMillis = Effect.map(
      Clock.monotonicTimeNanos,
      (ns) => Number(ns) / 1e6,
    );
    const watchdog = yield* Effect.provide(
      Watchdog,
      Watchdog.layer({
        holdLimitMs: 30_000,
        exit: (reason) => exits.push(reason),
        clocks: {
          wallMillis: Effect.map(
            testMillis,
            (ms) => ms + gaps.heldMs + gaps.sleptMs,
          ),
          awakeMillis: Effect.map(testMillis, (ms) => ms + gaps.heldMs),
        },
      }),
    );
    yield* watchdog.arm;
    yield* Effect.forkScoped(watchdog.run, { startImmediately: true });
    return { exits, gaps };
  });
}

it.effect("a main loop held up to the limit does not exit", () =>
  Effect.gen(function* () {
    const { exits, gaps } = yield* watch();
    gaps.heldMs = 30_000;
    yield* adjust(100);
    yield* adjust(100);
    expect(exits).toEqual([]);
  }),
);

it.effect("a main loop held past the limit exits once", () =>
  Effect.gen(function* () {
    const { exits, gaps } = yield* watch();
    gaps.heldMs = 30_001;
    yield* adjust(100);
    expect(exits).toEqual([
      "the main loop was held for 30001ms, past the 30000ms limit",
    ]);
    gaps.heldMs = 90_000;
    yield* adjust(60_000);
    expect(exits).toHaveLength(1);
  }),
);

it.effect("a sleep gap does not count as a hold", () =>
  Effect.gen(function* () {
    const { exits, gaps } = yield* watch();
    gaps.sleptMs = 3_600_000;
    yield* adjust(100);
    yield* adjust(100);
    expect(exits).toEqual([]);
  }),
);

it.effect("a hold inside the same sample as a sleep still exits", () =>
  Effect.gen(function* () {
    const { exits, gaps } = yield* watch();
    gaps.sleptMs = 600_000;
    gaps.heldMs = 40_000;
    yield* adjust(100);
    expect(exits).toEqual([
      "the main loop was held for 40000ms, past the 30000ms limit",
    ]);
  }),
);
