import { expect } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import type { BrakePressure } from "@codecast/machines/memory-brake";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { adjust } from "effect/testing/TestClock";
import { StartBrake } from "../src/effect";

const MINUTE = 60_000;
const GIB = 1024 ** 3;

function brake() {
  return Effect.provide(StartBrake, StartBrake.layer({ recheckMs: 15_000 }));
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
    const outcome = yield* service.hold({
      urgent: false,
      activeRuns: Effect.succeed(8),
    });
    expect(outcome).toEqual({ via: "clear", heldMs: 0, reason: null });
  }),
);

it.effect("the first run starts under critical pressure", () =>
  Effect.gen(function* () {
    const service = yield* brake();
    yield* sustained(service, "critical");
    const outcome = yield* service.hold({
      urgent: false,
      activeRuns: Effect.succeed(0),
    });
    expect(outcome.via).toBe("first-run");
    expect(outcome.heldMs).toBe(0);
  }),
);

it.effect("an urgent start bypasses the brake at once", () =>
  Effect.gen(function* () {
    const service = yield* brake();
    yield* sustained(service, "critical");
    const outcome = yield* service.hold({
      urgent: true,
      activeRuns: Effect.succeed(5),
    });
    expect(outcome.via).toBe("urgent");
    expect(outcome.heldMs).toBe(0);
  }),
);

it.effect("a held start is released at the maximum hold", () =>
  Effect.gen(function* () {
    const service = yield* brake();
    yield* sustained(service, "critical");
    const fiber = yield* Effect.forkChild(
      service.hold({ urgent: false, activeRuns: Effect.succeed(4) }),
      { startImmediately: true },
    );
    for (let elapsed = 0; elapsed < 10 * MINUTE - 30_000; elapsed += 30_000) {
      yield* observe(service, "critical");
      yield* adjust(30_000);
    }
    expect(fiber.pollUnsafe()).toBeUndefined();
    yield* observe(service, "critical");
    yield* adjust(30_000);
    const outcome = yield* Fiber.join(fiber);
    expect(outcome.via).toBe("max-hold");
    expect(outcome.heldMs).toBe(10 * MINUTE);
  }),
);

it.effect("a held start is released when the last active run ends", () =>
  Effect.gen(function* () {
    const service = yield* brake();
    yield* sustained(service, "critical");
    let active = 2;
    const fiber = yield* Effect.forkChild(
      service.hold({ urgent: false, activeRuns: Effect.sync(() => active) }),
      { startImmediately: true },
    );
    yield* observe(service, "critical");
    yield* adjust(15_000);
    expect(fiber.pollUnsafe()).toBeUndefined();
    active = 0;
    yield* adjust(15_000);
    const outcome = yield* Fiber.join(fiber);
    expect(outcome.via).toBe("first-run");
    expect(outcome.heldMs).toBe(30_000);
  }),
);
