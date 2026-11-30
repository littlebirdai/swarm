import { expect } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { adjust } from "effect/testing/TestClock";
import {
  DEFAULT_RESTART_LIMIT,
  superviseService,
  type SupervisedService,
} from "../src/effect";

function recordingHost() {
  const logs: string[] = [];
  const exits: string[] = [];
  return {
    logs,
    exits,
    host: {
      log: (message: string) => logs.push(message),
      exit: (reason: string) => exits.push(reason),
    },
  };
}

function failingService(service: SupervisedService) {
  return Effect.gen(function* () {
    let runs = 0;
    const recorded = recordingHost();
    const fiber = yield* Effect.forkChild(
      superviseService(
        service,
        Effect.suspend(() => {
          runs++;
          return Effect.die(new Error(`${service} broke`));
        }),
        { host: recorded.host, limit: DEFAULT_RESTART_LIMIT, backoffMs: 1_000 },
      ),
      { startImmediately: true },
    );
    return { fiber, recorded, runs: () => runs };
  });
}

it.effect(
  "the limit stops the restarts at the sixth failure inside the window",
  () =>
    Effect.gen(function* () {
      const { fiber, recorded, runs } = yield* failingService("watchdog");
      yield* adjust(4_000);
      expect(runs()).toBe(5);
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* adjust(1_000);
      expect(runs()).toBe(6);
      yield* Fiber.join(fiber);
      yield* adjust(60 * 60_000);
      expect(runs()).toBe(6);
      expect(
        recorded.logs.filter((line) => line === "[EDGE] Restarting watchdog"),
      ).toHaveLength(5);
      expect(recorded.logs.at(-1)).toStartWith(
        "[CRITICAL] [EDGE] watchdog failed 6 times within 600000ms; its restarts stop: ",
      );
      expect(recorded.exits).toEqual([]);
    }),
);

it.effect("the window starts again 10 minutes after its first failure", () =>
  Effect.gen(function* () {
    let runs = 0;
    const recorded = recordingHost();
    const fiber = yield* Effect.forkChild(
      superviseService(
        "edge-link",
        Effect.suspend(() => {
          runs++;
          const broke = Effect.die(new Error("link broke"));
          return runs === 4
            ? Effect.andThen(Effect.sleep(600_000), broke)
            : broke;
        }),
        { host: recorded.host, limit: DEFAULT_RESTART_LIMIT, backoffMs: 1_000 },
      ),
      { startImmediately: true },
    );
    yield* adjust(3_000);
    expect(runs).toBe(4);
    yield* adjust(600_000);
    expect(runs).toBe(4);
    yield* adjust(1_000);
    expect(runs).toBe(5);
    yield* adjust(3_000);
    expect(runs).toBe(8);
    expect(recorded.exits).toEqual([]);
    expect(fiber.pollUnsafe()).toBeUndefined();
    yield* adjust(1_000);
    expect(runs).toBe(9);
    yield* Fiber.join(fiber);
    expect(recorded.exits).toEqual([
      "edge-link failed 6 times within 600000ms",
    ]);
    expect(
      recorded.logs.filter((line) => line === "[EDGE] Restarting edge-link"),
    ).toHaveLength(8);
  }),
);

for (const service of ["edge-link", "delivery"] as const) {
  it.effect(`a limit on ${service} exits the machine service`, () =>
    Effect.gen(function* () {
      const { fiber, recorded, runs } = yield* failingService(service);
      yield* adjust(5_000);
      yield* Fiber.join(fiber);
      expect(runs()).toBe(6);
      expect(recorded.exits).toEqual([
        `${service} failed 6 times within 600000ms`,
      ]);
      expect(recorded.logs.at(-1)).toStartWith(
        `[CRITICAL] [EDGE] ${service} failed 6 times within 600000ms; its restarts stop and the machine service exits for the operating system to start it again: `,
      );
    }),
  );
}

it.effect("a limit on the watchdog does not exit the machine service", () =>
  Effect.gen(function* () {
    const { fiber, recorded, runs } = yield* failingService("watchdog");
    yield* adjust(5_000);
    yield* Fiber.join(fiber);
    expect(runs()).toBe(6);
    expect(recorded.exits).toEqual([]);
  }),
);

it.effect("interrupting a supervised service neither restarts nor exits", () =>
  Effect.gen(function* () {
    let runs = 0;
    const recorded = recordingHost();
    const fiber = yield* Effect.forkChild(
      superviseService(
        "edge-link",
        Effect.suspend(() => {
          runs++;
          return Effect.never;
        }),
        { host: recorded.host, limit: DEFAULT_RESTART_LIMIT, backoffMs: 1_000 },
      ),
      { startImmediately: true },
    );
    yield* adjust(0);
    yield* Fiber.interrupt(fiber);
    yield* adjust(60_000);
    expect(runs).toBe(1);
    expect(recorded.logs).toEqual([]);
    expect(recorded.exits).toEqual([]);
  }),
);

function sixthFailureAt(sixthRunMs: number) {
  return Effect.gen(function* () {
    let runs = 0;
    const recorded = recordingHost();
    const fiber = yield* Effect.forkChild(
      superviseService(
        "edge-link",
        Effect.suspend(() => {
          runs++;
          const broke = Effect.die(new Error("link broke"));
          return runs === 6
            ? Effect.andThen(Effect.sleep(sixthRunMs), broke)
            : broke;
        }),
        { host: recorded.host, limit: DEFAULT_RESTART_LIMIT, backoffMs: 1_000 },
      ),
      { startImmediately: true },
    );
    yield* adjust(5_000 + sixthRunMs);
    return { fiber, recorded, runs: () => runs };
  });
}

it.effect("a sixth failure exactly 600000 ms after the first exits", () =>
  Effect.gen(function* () {
    const { fiber, recorded, runs } = yield* sixthFailureAt(595_000);
    yield* Fiber.join(fiber);
    expect(runs()).toBe(6);
    expect(recorded.exits).toEqual([
      "edge-link failed 6 times within 600000ms",
    ]);
  }),
);

it.effect("a sixth failure 600001 ms after the first starts a new window", () =>
  Effect.gen(function* () {
    const { fiber, recorded, runs } = yield* sixthFailureAt(595_001);
    expect(runs()).toBe(6);
    expect(recorded.exits).toEqual([]);
    expect(fiber.pollUnsafe()).toBeUndefined();
    yield* adjust(1_000);
    expect(runs()).toBe(7);
    yield* adjust(4_000);
    expect(runs()).toBe(11);
    yield* Fiber.join(fiber);
    expect(recorded.exits).toEqual([
      "edge-link failed 6 times within 600000ms",
    ]);
  }),
);
