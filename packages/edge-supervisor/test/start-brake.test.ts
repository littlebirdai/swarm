import { expect } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import type { BrakePressure } from "@codecast/machines/memory-brake";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { adjust } from "effect/testing/TestClock";
import { StartBrake } from "../src/effect";

const MINUTE = 60_000;
const GIB = 1024 ** 3;

function brake() {
  return Effect.provide(StartBrake, StartBrake.layer());
}

function observe(
  service: StartBrake["Service"],
  pressure: BrakePressure,
  extra: { swapInBytes?: number; swapUsedBytes?: number } = {},
) {
  return Effect.gen(function* () {
    const at = yield* Clock.currentTimeMillis;
    yield* service.observe({ at, pressure, ...extra });
  });
}

function sustained(service: StartBrake["Service"], pressure: BrakePressure) {
  return Effect.gen(function* () {
    for (let i = 0; i < 3; i++) {
      yield* observe(service, pressure);
      yield* adjust(30_000);
    }
    yield* observe(service, pressure);
  });
}

it.effect(
  "sustained critical pressure holds a start while a run is active",
  () =>
    Effect.gen(function* () {
      const service = yield* brake();
      yield* sustained(service, "critical");
      const decision = yield* service.decide({ urgent: false, activeRuns: 1 });
      expect(decision.admit).toBe(false);
    }),
);

it.effect("a swap-in spike inside the window holds a start", () =>
  Effect.gen(function* () {
    const service = yield* brake();
    yield* observe(service, "normal", { swapInBytes: 0 });
    yield* adjust(30_000);
    yield* observe(service, "normal", { swapInBytes: GIB });
    const decision = yield* service.decide({ urgent: false, activeRuns: 2 });
    expect(decision.admit).toBe(false);
  }),
);

it.effect("pressure that left the three minute window no longer holds", () =>
  Effect.gen(function* () {
    const service = yield* brake();
    yield* observe(service, "critical", { swapInBytes: 0 });
    yield* adjust(30_000);
    yield* observe(service, "critical", { swapInBytes: 4 * GIB });
    yield* adjust(3 * MINUTE + 1_000);
    yield* observe(service, "normal", { swapInBytes: 4 * GIB });
    const decision = yield* service.decide({ urgent: false, activeRuns: 3 });
    expect(decision).toEqual({ admit: true, via: "clear", reason: null });
  }),
);

it.effect("normal load admits at once", () =>
  Effect.gen(function* () {
    const service = yield* brake();
    yield* sustained(service, "normal");
    expect(yield* service.decide({ urgent: false, activeRuns: 8 })).toEqual({
      admit: true,
      via: "clear",
      reason: null,
    });
  }),
);

it.effect("the first run starts under critical pressure", () =>
  Effect.gen(function* () {
    const service = yield* brake();
    yield* sustained(service, "critical");
    const decision = yield* service.decide({ urgent: false, activeRuns: 0 });
    expect(decision).toMatchObject({ admit: true, via: "first-run" });
  }),
);

it.effect("an urgent start bypasses the brake at once", () =>
  Effect.gen(function* () {
    const service = yield* brake();
    yield* sustained(service, "critical");
    const decision = yield* service.decide({ urgent: true, activeRuns: 5 });
    expect(decision).toMatchObject({ admit: true, via: "urgent" });
  }),
);

it.effect("a held start is released at the maximum hold", () =>
  Effect.gen(function* () {
    const service = yield* brake();
    yield* sustained(service, "critical");
    const heldSince = yield* Clock.currentTimeMillis;
    for (let elapsed = 0; elapsed < 10 * MINUTE - 30_000; elapsed += 30_000) {
      yield* observe(service, "critical");
      yield* adjust(30_000);
      const held = yield* service.decide({
        urgent: false,
        activeRuns: 4,
        heldSince,
      });
      expect(held.admit).toBe(false);
    }
    yield* observe(service, "critical");
    yield* adjust(30_000);
    expect(
      yield* service.decide({ urgent: false, activeRuns: 4, heldSince }),
    ).toMatchObject({ admit: true, via: "max-hold" });
  }),
);

it.effect("a sample from a host clock ahead of this one still holds", () =>
  Effect.gen(function* () {
    const service = yield* brake();
    const now = yield* Clock.currentTimeMillis;
    yield* service.observe({ at: now + 2_000, pressure: "critical" });
    const decision = yield* service.decide({ urgent: false, activeRuns: 1 });
    expect(decision.admit).toBe(false);
  }),
);
