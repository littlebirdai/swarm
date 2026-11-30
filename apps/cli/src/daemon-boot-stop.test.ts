import { expect, test } from "bun:test";
import { createBootStop } from "./daemon-boot-stop.js";

function bootWithShutdownDuringIngest() {
  const steps: string[] = [];
  let shuttingDown = false;
  const logs: string[] = [];
  const bootStop = createBootStop(
    () => shuttingDown,
    (message) => logs.push(message),
  );
  let finishIngest!: () => void;
  const ingestStarted = new Promise<void>((resolve) => {
    finishIngest = resolve;
  });
  let reachFenced!: () => void;
  const fencedAwaited = new Promise<void>((resolve) => {
    reachFenced = resolve;
  });
  let finishFenced!: () => void;
  const fencedStarted = new Promise<void>((resolve) => {
    finishFenced = resolve;
  });
  const boot = async () => {
    await ingestStarted;
    if (bootStop.stopped()) return;
    steps.push("watchers");
    reachFenced();
    await fencedStarted;
    if (
      bootStop.stopped(
        () =>
          new Promise<void>((resolve) =>
            setTimeout(() => {
              steps.push("fenced stopped");
              resolve();
            }, 5),
          ),
      )
    )
      return;
    steps.push("command subscription");
  };
  return {
    steps,
    logs,
    bootStop,
    boot,
    beginShutdown: () => {
      shuttingDown = true;
    },
    finishIngest,
    fencedAwaited,
    finishFenced,
  };
}

test("a shutdown during the ingest await stops the boot before the next part", async () => {
  const run = bootWithShutdownDuringIngest();
  const booting = run.boot();
  run.beginShutdown();
  run.finishIngest();
  await booting;
  await run.bootStop.settled();
  expect(run.steps).toEqual([]);
});

test("a part that finished starting during the shutdown is stopped, and the shutdown waits for it", async () => {
  const run = bootWithShutdownDuringIngest();
  const booting = run.boot();
  run.finishIngest();
  await run.fencedAwaited;
  run.beginShutdown();
  run.finishFenced();
  await booting;
  expect(run.steps).toEqual(["watchers"]);
  await run.bootStop.settled();
  expect(run.steps).toEqual(["watchers", "fenced stopped"]);
});

test("boot continues when no shutdown has started", async () => {
  const run = bootWithShutdownDuringIngest();
  const booting = run.boot();
  run.finishIngest();
  run.finishFenced();
  await booting;
  expect(run.steps).toEqual(["watchers", "command subscription"]);
});

test("a late stop that fails is logged and does not block the shutdown", async () => {
  const logs: string[] = [];
  const bootStop = createBootStop(
    () => true,
    (message) => logs.push(message),
  );
  expect(
    bootStop.stopped(() => {
      throw new Error("still starting");
    }),
  ).toBe(true);
  await bootStop.settled();
  expect(logs).toEqual([
    "[BOOT] A part that started during the shutdown did not stop: still starting",
  ]);
});

test("a late stop that never settles does not hold the shutdown past the limit", async () => {
  const logs: string[] = [];
  const bootStop = createBootStop(
    () => true,
    (message) => logs.push(message),
    20,
  );
  expect(bootStop.stopped(() => new Promise<never>(() => {}))).toBe(true);
  const outcome = await Promise.race([
    bootStop.settled().then(() => "settled"),
    new Promise((resolve) => setTimeout(() => resolve("stalled"), 2_000)),
  ]);
  expect(outcome).toBe("settled");
  expect(logs).toEqual([
    "[BOOT] The parts that started during the shutdown did not stop within 20ms; the shutdown continues",
  ]);
});
