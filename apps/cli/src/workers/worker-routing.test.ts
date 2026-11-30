import { expect, spyOn, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { SharedWorkerThreadPool } from "../daemon-pool-worker-host.js";
import {
  activeProbeWorker,
  closeDaemonWorkers,
  configureDaemonWorkers,
  daemonWorkerHealth,
  exitDaemonWorkersSync,
  observeDaemonWorkers,
  resetDaemonWorkersForTest,
  routeProbe,
  scanWorkerHost,
} from "./bridge.js";
import { encodeFrame, type WorkerFrame } from "./protocol.js";
import { WorkerUnavailable } from "./worker-errors.js";

type ProbeChild = EventEmitter & {
  pid: number;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
};

function fakeProbe() {
  const children: ProbeChild[] = [];
  const firstRequest = Promise.withResolvers<WorkerFrame>();
  const killed: number[] = [];
  let activeRequest = firstRequest;
  function makeChild() {
    const pid = 900100 + children.length;
    const child = Object.assign(new EventEmitter(), {
      pid,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    child.stdin.on("data", (line: Buffer) =>
      activeRequest.resolve(JSON.parse(line.toString())),
    );
    children.push(child);
    return child;
  }
  return {
    options: {
      invocation: { command: "owned-probe-fixture", args: [] },
      spawnChild: () => makeChild() as unknown as ChildProcess,
      killChild: (child: ChildProcess) => killed.push(child.pid!),
    },
    firstRequest: firstRequest.promise,
    nextRequest() {
      activeRequest = Promise.withResolvers<WorkerFrame>();
      return activeRequest.promise;
    },
    child: () => children[0],
    killed,
  };
}

const fallback = async (options: unknown) => ({ fallback: options });
const readProbe = (options: unknown = {}) =>
  routeProbe("ps", ["aux"], options, fallback);

test("P8 and S14 reject while starting, cooling down, recreating and closing", async () => {
  const probe = fakeProbe();
  const startPool = spyOn(SharedWorkerThreadPool, "start").mockRejectedValue(
    new Error("worker fixture failed to start"),
  );
  const scheduled: Array<() => void> = [];
  const realTimeout = globalThis.setTimeout;
  const clock = spyOn(globalThis, "setTimeout");
  clock.mockImplementation(((handler: () => void, ms?: number) => {
    if (ms === 30_000) scheduled.push(handler);
    return realTimeout(handler, ms);
  }) as typeof setTimeout);
  const poolCooling = Promise.withResolvers<void>();
  let finishRecreation: (() => void) | undefined;
  observeDaemonWorkers({
    onActive() {},
    onHealth(side, health) {
      if (side === "workerPoolHealth" && health.status === "degraded")
        poolCooling.resolve();
    },
    log() {},
  });
  const unavailable = async (retryAt?: { pool: number; probe: number }) => {
    const expectedPool = new WorkerUnavailable(
      "worker pool unavailable",
      retryAt?.pool ?? daemonWorkerHealth().pool.retryAt,
    );
    const expectedProbe = new WorkerUnavailable(
      "probe unavailable",
      retryAt?.probe ?? daemonWorkerHealth().probe.retryAt,
    );
    const [scan, probeRequest] = await Promise.all([
      scanWorkerHost()!
        .request("ping", null)
        .catch((error: unknown) => error),
      readProbe().catch((error: unknown) => error),
    ]);
    expect(scan).toBeInstanceOf(WorkerUnavailable);
    expect(scan).toMatchObject({
      message: expectedPool.message,
      retryAt: expectedPool.retryAt,
    });
    expect(probeRequest).toBeInstanceOf(WorkerUnavailable);
    expect(probeRequest).toMatchObject({
      message: expectedProbe.message,
      retryAt: expectedProbe.retryAt,
    });
  };
  try {
    expect(await readProbe({ timeout: 20 })).toEqual({
      fallback: { timeout: 20 },
    });
    expect(scanWorkerHost()).toBeNull();
    const configuring = configureDaemonWorkers({ probe: probe.options });
    expect(daemonWorkerHealth().probe.status).toBe("starting");
    await unavailable();
    await probe.firstRequest;
    await poolCooling.promise;
    probe.child().emit("exit", 1);
    await configuring;
    const cooling = {
      pool: daemonWorkerHealth().pool.retryAt,
      probe: daemonWorkerHealth().probe.retryAt,
    };
    expect(cooling.pool).toBeGreaterThan(Date.now());
    expect(cooling.probe).toBeGreaterThan(Date.now());
    await unavailable(cooling);

    expect(scheduled).toHaveLength(2);
    const poolRecreating = Promise.withResolvers<SharedWorkerThreadPool>();
    startPool.mockImplementation(() => {
      finishRecreation = () =>
        poolRecreating.reject(new Error("worker fixture disposed"));
      return poolRecreating.promise;
    });
    const probeRecreating = probe.nextRequest();
    for (const callback of scheduled) callback();
    await probeRecreating;
    expect(startPool).toHaveBeenCalledTimes(2);
    await unavailable();
    const closing = closeDaemonWorkers();
    try {
      expect(scanWorkerHost()!.state.closed).toBe(true);
      await unavailable({ pool: 0, probe: 0 });
    } finally {
      finishRecreation?.();
      await closing;
    }
    await expect(readProbe()).rejects.toBeInstanceOf(WorkerUnavailable);
    expect(await routeProbe("unmapped", [], { timeout: 42 }, fallback)).toEqual(
      { fallback: { timeout: 42 } },
    );
  } finally {
    finishRecreation?.();
    clock.mockRestore();
    startPool.mockRestore();
    await closeDaemonWorkers();
    resetDaemonWorkersForTest();
  }
});

test("P8 maps a probe deadline and S11/P10 synchronously close both worker hosts", async () => {
  const probe = fakeProbe();
  const configuring = configureDaemonWorkers({ probe: probe.options });
  try {
    const ping = await probe.firstRequest;
    probe.child().stdout.write(
      encodeFrame({
        v: 1,
        kind: "probe",
        type: "result",
        id: ping.id,
        operation: "ping",
        result: "pong",
      }),
    );
    await configuring;
    const scan = scanWorkerHost()!;
    expect(await scan.request("ping", null)).toBe("pong");
    expect(daemonWorkerHealth().probe.status).toBe("ok");

    const frame = probe.nextRequest();
    const result = readProbe({ timeout: 250 }).catch((error: unknown) => error);
    const request = await frame;
    expect(request).toMatchObject({
      operation: "read",
      payload: { operation: "ps", args: ["aux"], options: { timeout: 250 } },
    });
    probe.child().stdout.write(
      encodeFrame({
        v: 1,
        kind: "probe",
        type: "error",
        id: request.id,
        error: "deadline",
      }),
    );
    expect(await result).toMatchObject({
      message: "ps probe timed out",
      code: "ETIMEDOUT",
      status: null,
      signal: "SIGKILL",
      killed: true,
      stdout: "",
      stderr: "",
    });

    const host = activeProbeWorker()!;
    expect(host.state.pid).toBe(probe.child().pid);
    exitDaemonWorkersSync();
    expect(probe.killed).toEqual([probe.child().pid]);
    expect(host.state.closed).toBe(true);
    expect(scan.state).toMatchObject({
      closed: true,
      pid: null,
      generation: 0,
    });
    await expect(scan.request("ping", null)).rejects.toBeInstanceOf(
      WorkerUnavailable,
    );
    await expect(readProbe()).rejects.toBeInstanceOf(WorkerUnavailable);
  } finally {
    await closeDaemonWorkers();
    resetDaemonWorkersForTest();
  }
});
