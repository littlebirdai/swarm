import { expect } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import {
  ExtRunner,
  type ExtRunnerOptions,
  type RunnerPoolStats,
} from "../src/effect";
import { publicLookup, request, SLOW } from "./runner-fixtures";

const quick = (source: string) => request({ source, limits: {} });

const OK = quick(`extension.action("go", () => "ok")`);

const HANGING = request({
  source: `extension.action("go", (ctx) => ctx.read("tasks"))`,
  grants: ["read:tasks"],
  caller: { read: ["tasks"], write: [] },
  limits: { wallTimeoutMs: 60_000 },
});

function withRunner<A, E>(
  options: ExtRunnerOptions,
  body: (runner: ExtRunner["Service"]) => Effect.Effect<A, E>,
) {
  return Effect.provide(
    Effect.flatMap(ExtRunner, body),
    ExtRunner.layer({
      ...options,
      adapters: { lookup: publicLookup, ...options.adapters },
    }),
  );
}

const pause = (ms: number) => Effect.promise(() => Bun.sleep(ms));

function waitForStats(
  runner: ExtRunner["Service"],
  ready: (stats: RunnerPoolStats) => boolean,
) {
  return Effect.gen(function* () {
    for (let attempt = 0; attempt < 200; attempt++) {
      const stats = yield* runner.stats();
      if (ready(stats)) return stats;
      yield* pause(10);
    }
    return yield* Effect.die(new Error("pool never reached the state"));
  });
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

it.effect(
  "consecutive runs reuse one warm worker process",
  () =>
    withRunner({ pool: { maxConcurrency: 1 } }, (runner) =>
      Effect.gen(function* () {
        const first = yield* runner.run(OK);
        const afterFirst = yield* runner.stats();
        for (let i = 0; i < 4; i++)
          expect((yield* runner.run(OK)).phase).toBe("completed");
        const afterFive = yield* runner.stats();
        expect(first.phase).toBe("completed");
        expect(afterFirst.workerPids.length).toBe(1);
        expect(afterFive.workerPids).toEqual(afterFirst.workerPids);
        expect(afterFive.spawnedWorkers).toBe(1);
        expect(afterFive.idleWorkers).toBe(1);
      }),
    ),
  SLOW,
);

it.effect(
  "a warm worker starts every run in a fresh realm",
  () =>
    withRunner({ pool: { maxConcurrency: 1 } }, (runner) =>
      Effect.gen(function* () {
        const polluter = yield* runner.run(
          request({
            source: `
              globalThis.leaked = "secret";
              Object.prototype.polluted = true;
              Array.prototype.push = () => "hijacked";
              JSON.stringify = () => "hijacked";
              extension.action("first", () => "first");
              extension.action("go", () => "polluted");`,
            limits: {},
          }),
        );
        const probe = yield* runner.run(
          quick(`extension.action("go", () => {
            const list = [];
            list.push(1);
            return {
              leaked: typeof globalThis.leaked,
              polluted: ({}).polluted === undefined,
              push: list.length,
              stringify: JSON.stringify({ a: 1 }),
            };
          })`),
        );
        const stale = yield* runner.run(
          request({
            source: `extension.action("other", () => 1)`,
            entry: { kind: "action", name: "first" },
            limits: {},
          }),
        );
        const stats = yield* runner.stats();
        expect(polluter.phase).toBe("completed");
        expect(probe.value).toEqual({
          leaked: "undefined",
          polluted: true,
          push: 1,
          stringify: '{"a":1}',
        });
        expect(stale.phase).toBe("failed");
        expect(stale.reason).toBe("No action handler named first");
        expect(stats.spawnedWorkers).toBe(1);
      }),
    ),
  SLOW,
);

it.effect(
  "runs past the concurrency cap queue, and an interrupted queued run never starts",
  () => {
    const release: (() => void)[] = [];
    const reads: string[] = [];
    const adapters = {
      read: (collection: string) =>
        new Promise<unknown>((resolve) => {
          reads.push(collection);
          release.push(() => resolve(collection));
        }),
    };
    return withRunner({ adapters, pool: { maxConcurrency: 2 } }, (runner) =>
      Effect.gen(function* () {
        const fibers = [];
        for (let i = 0; i < 4; i++)
          fibers.push(yield* Effect.forkChild(runner.run(HANGING)));
        const saturated = yield* waitForStats(
          runner,
          (stats) => stats.running === 2 && reads.length === 2,
        );
        expect(saturated.queued).toBe(2);
        expect(saturated.workerPids.length).toBe(2);
        yield* Fiber.interrupt(fibers[3]!);
        expect((yield* runner.stats()).queued).toBe(1);
        release.shift()!();
        yield* waitForStats(runner, () => reads.length === 3);
        for (const resolve of release.splice(0)) resolve();
        const results = [];
        for (const fiber of fibers.slice(0, 3))
          results.push(yield* Fiber.join(fiber));
        expect(results.map((result) => result.phase)).toEqual([
          "completed",
          "completed",
          "completed",
        ]);
        expect(reads.length).toBe(3);
        const settled = yield* runner.stats();
        expect(settled.running).toBe(0);
        expect(settled.queued).toBe(0);
        expect(settled.spawnedWorkers).toBe(2);
      }),
    );
  },
  SLOW,
);

for (const [label, halted, phase] of [
  [
    "a timed out run",
    request({
      source: `extension.action("go", () => { for (;;) {} })`,
      limits: { cpuTimeoutMs: 50 },
    }),
    "timed_out",
  ],
  [
    "a memory exceeded run",
    request({
      source: `extension.action("go", () => new Array(16_000_000).fill(1.5).length)`,
      limits: { maxMemoryBytes: 8 * 1024 * 1024 },
    }),
    "memory_exceeded",
  ],
  [
    "a wall clock timeout",
    request({
      source: `extension.action("go", (ctx) => ctx.read("tasks"))`,
      grants: ["read:tasks"],
      caller: { read: ["tasks"], write: [] },
      limits: { wallTimeoutMs: 200 },
    }),
    "timed_out",
  ],
] as const) {
  it.effect(
    `${label} kills its worker and the next run gets a fresh one`,
    () =>
      withRunner(
        {
          adapters: { read: () => new Promise(() => {}) },
          pool: { maxConcurrency: 1 },
        },
        (runner) =>
          Effect.gen(function* () {
            yield* runner.run(OK);
            const [warm] = (yield* runner.stats()).workerPids;
            expect((yield* runner.run(halted)).phase).toBe(phase);
            yield* waitForStats(
              runner,
              (stats) => !stats.workerPids.includes(warm!),
            );
            expect(processAlive(warm!)).toBe(false);
            expect((yield* runner.run(OK)).phase).toBe("completed");
            const stats = yield* runner.stats();
            expect(stats.workerPids.length).toBe(1);
            expect(stats.workerPids).not.toContain(warm);
            expect(stats.spawnedWorkers).toBe(2);
          }),
      ),
    SLOW,
  );
}

it.effect(
  "interrupting a running run kills its worker without poisoning the pool",
  () =>
    withRunner(
      {
        adapters: { read: () => new Promise(() => {}) },
        pool: { maxConcurrency: 1 },
      },
      (runner) =>
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(runner.run(HANGING));
          const busy = yield* waitForStats(
            runner,
            (stats) => stats.running === 1,
          );
          const [pid] = busy.workerPids;
          yield* Fiber.interrupt(fiber);
          yield* waitForStats(runner, (stats) => stats.workerPids.length === 0);
          expect(processAlive(pid!)).toBe(false);
          expect((yield* runner.run(OK)).phase).toBe("completed");
        }),
    ),
  SLOW,
);

it.effect(
  "a worker that dies mid-run fails only that run",
  () =>
    withRunner(
      {
        adapters: { read: () => new Promise(() => {}) },
        pool: { maxConcurrency: 1 },
      },
      (runner) =>
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(runner.run(HANGING));
          const busy = yield* waitForStats(
            runner,
            (stats) => stats.running === 1,
          );
          process.kill(busy.workerPids[0]!, "SIGKILL");
          const died = yield* Fiber.join(fiber);
          expect(died.phase).toBe("failed");
          expect(died.reason).toStartWith("Sandbox exited with code");
          expect((yield* runner.run(OK)).phase).toBe("completed");
        }),
    ),
  SLOW,
);

it.effect(
  "an idle worker that crashed is replaced by the next run",
  () =>
    withRunner({ pool: { maxConcurrency: 1 } }, (runner) =>
      Effect.gen(function* () {
        yield* runner.run(OK);
        const [warm] = (yield* runner.stats()).workerPids;
        process.kill(warm!, "SIGKILL");
        const next = yield* runner.run(OK);
        expect(next.phase).toBe("completed");
        const stats = yield* waitForStats(
          runner,
          (current) => !current.workerPids.includes(warm!),
        );
        expect(stats.spawnedWorkers).toBe(2);
        expect(stats.idleWorkers).toBe(1);
      }),
    ),
  SLOW,
);

it.effect(
  "a worker is recycled after its run budget",
  () =>
    withRunner({ pool: { maxConcurrency: 1, maxRunsPerWorker: 2 } }, (runner) =>
      Effect.gen(function* () {
        const seen = new Set<number>();
        for (let i = 0; i < 5; i++) {
          expect((yield* runner.run(OK)).phase).toBe("completed");
          for (const pid of (yield* runner.stats()).workerPids) seen.add(pid);
        }
        const stats = yield* runner.stats();
        expect(stats.spawnedWorkers).toBe(3);
        expect(seen.size).toBe(3);
      }),
    ),
  SLOW,
);

it.effect(
  "closing the runner reaps idle and busy workers",
  () =>
    Effect.gen(function* () {
      const pids = yield* withRunner(
        {
          adapters: { read: () => new Promise(() => {}) },
          pool: { maxConcurrency: 2 },
        },
        (runner) =>
          Effect.gen(function* () {
            yield* Effect.all([runner.run(OK), runner.run(OK)], {
              concurrency: 2,
            });
            yield* Effect.forkChild(runner.run(HANGING));
            const stats = yield* waitForStats(
              runner,
              (current) => current.running === 1 && current.idleWorkers === 1,
            );
            return stats.workerPids;
          }),
      );
      expect(pids.length).toBe(2);
      for (const pid of pids) expect(processAlive(pid)).toBe(false);
    }),
  SLOW,
);
