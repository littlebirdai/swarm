import { expect } from "bun:test";
import { fileURLToPath } from "node:url";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import { runSandboxed } from "../src/sandbox";
import { makeWorkerPool, sandboxSpawnSpec } from "../src/worker-pool";
import { request, SLOW } from "./runner-fixtures";

const SCRIPTED_CHILD = fileURLToPath(
  new URL("./scripted-sandbox-child.ts", import.meta.url),
);

function scriptedPool() {
  return makeWorkerPool({
    spec: { ...sandboxSpawnSpec(), cmd: [process.execPath, SCRIPTED_CHILD] },
    maxRunsPerWorker: 64,
  });
}

const untracked = () => () => {};

function withPool<A>(
  body: (pool: ReturnType<typeof scriptedPool>) => Effect.Effect<A>,
) {
  return Effect.acquireUseRelease(Effect.sync(scriptedPool), body, (pool) =>
    Effect.promise(() => pool.close()),
  );
}

const script = (pool: ReturnType<typeof scriptedPool>, source: string) =>
  runSandboxed(
    request({ source, limits: { wallTimeoutMs: 5_000 } }),
    {},
    untracked,
    pool,
  );

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const exited = (pid: number) =>
  Effect.promise(async () => {
    for (let attempt = 0; attempt < 200 && processAlive(pid); attempt++)
      await Bun.sleep(10);
    return !processAlive(pid);
  });

it.effect(
  "a clean run returns its worker to the idle pool",
  () =>
    withPool((pool) =>
      Effect.gen(function* () {
        const result = yield* script(pool, "ok");
        expect(result.phase).toBe("completed");
        expect(result.value).toBe(1);
        expect(pool.stats().idleWorkers).toBe(1);
      }),
    ),
  SLOW,
);

for (const [label, source, reason] of [
  ["malformed JSON in done", "malformed-done", "Handler result was not JSON"],
  ["a non-string done value", "non-string-done", "Malformed sandbox message"],
] as const) {
  it.effect(
    `${label} fails the run and kills the worker`,
    () =>
      withPool((pool) =>
        Effect.gen(function* () {
          const result = yield* script(pool, source);
          const [pid] = pool.stats().workerPids;
          expect(result.phase).toBe("failed");
          expect(result.reason).toBe(reason);
          expect(pool.stats().idleWorkers).toBe(0);
          expect(yield* exited(pid!)).toBe(true);
        }),
      ),
    SLOW,
  );
}

for (const [label, source] of [
  ["trailing bytes after done", "trailing-bytes"],
  ["a full line after done", "extra-line"],
] as const) {
  it.effect(
    `${label} completes the run but kills the worker`,
    () =>
      withPool((pool) =>
        Effect.gen(function* () {
          const result = yield* script(pool, source);
          const [pid] = pool.stats().workerPids;
          expect(result.phase).toBe("completed");
          expect(pool.stats().idleWorkers).toBe(0);
          expect(yield* exited(pid!)).toBe(true);
          expect(pool.stats().spawnedWorkers).toBe(1);
        }),
      ),
    SLOW,
  );
}

it.effect(
  "a reused worker that dies before any output is retried once on a fresh worker",
  () =>
    withPool((pool) =>
      Effect.gen(function* () {
        expect((yield* script(pool, "crash-on-reuse")).phase).toBe("completed");
        const [warm] = pool.stats().workerPids;
        const result = yield* script(pool, "crash-on-reuse");
        expect(result.phase).toBe("completed");
        expect(pool.stats().spawnedWorkers).toBe(2);
        expect(pool.stats().workerPids).not.toContain(warm);
      }),
    ),
  SLOW,
);

it.effect(
  "a fresh worker that dies before any output fails without a retry",
  () =>
    withPool((pool) =>
      Effect.gen(function* () {
        const result = yield* script(pool, "crash");
        expect(result.phase).toBe("failed");
        expect(result.reason).toStartWith("Sandbox exited with code 1");
        expect(pool.stats().spawnedWorkers).toBe(1);
      }),
    ),
  SLOW,
);
