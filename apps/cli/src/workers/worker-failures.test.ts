import { afterEach, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { pollUntil } from "../test-helpers/pollUntil.js";
import {
  closeDaemonWorkers,
  resetDaemonWorkersForTest,
  activeProbeWorker,
  configureDaemonWorkers,
  routeProbe,
} from "./bridge.js";
import { encodeFrame, type WorkerFrame } from "./protocol.js";

afterEach(async () => {
  await closeDaemonWorkers();
  resetDaemonWorkersForTest();
});

function childFixture() {
  const inbox: WorkerFrame[] = [];
  const child = Object.assign(new EventEmitter(), {
    pid: 900001,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  child.stdin.on("data", (chunk) => {
    const frame = JSON.parse(chunk.toString()) as WorkerFrame;
    if (frame.operation === "ping") {
      queueMicrotask(() =>
        child.stdout.write(
          encodeFrame({
            v: 1,
            kind: "probe",
            type: "result",
            id: frame.id,
            operation: "ping",
            result: "pong",
          }),
        ),
      );
    } else inbox.push(frame);
  });
  const respond = (index: number, stdout: string) =>
    child.stdout.write(
      encodeFrame({
        v: 1,
        kind: "probe",
        type: "result",
        id: inbox[index].id,
        operation: "read",
        result: { status: 0, signal: null, killed: false, stdout, stderr: "" },
      }),
    );
  return {
    inbox,
    respond,
    options: {
      invocation: { command: "owned-fixture", args: [] },
      spawnChild: () => child as unknown as ChildProcess,
      killChild: () => {},
    },
  };
}

test("out-of-order worker replies reach the caller that owns each request", async () => {
  const child = childFixture();
  await configureDaemonWorkers({ probe: child.options });
  const noFallback = async (): Promise<{ stdout: string; stderr: string }> => {
    throw new Error("unexpected fallback");
  };
  const first = routeProbe("ps", ["aux"], { timeout: 5000 }, noFallback);
  const second = routeProbe("ps", ["aux"], { timeout: 5000 }, noFallback);
  const delivered = Promise.allSettled([first, second]);
  await pollUntil(() => child.inbox.length === 2, "both requests reach worker");
  child.respond(1, "second");
  expect(await Promise.race([first, second])).toEqual({
    stdout: "second",
    stderr: "",
  });
  child.respond(0, "first");
  expect(await delivered).toEqual([
    { status: "fulfilled", value: { stdout: "first", stderr: "" } },
    { status: "fulfilled", value: { stdout: "second", stderr: "" } },
  ]);
});

test("a slow-start worker result cannot be accepted past its request deadline", async () => {
  const child = childFixture();
  let wall = Date.now();
  let mono = 0;
  await configureDaemonWorkers({
    probe: {
      ...child.options,
      clock: { wall: () => wall, mono: () => mono },
    },
  });
  const host = activeProbeWorker()!;
  const read = host.request(
    "read",
    { operation: "ps", args: ["aux"], options: {} },
    { timeoutMs: 5000 },
  );
  const outcome = Promise.allSettled([read]);
  await pollUntil(
    () => child.inbox.length === 1,
    "request reaches slow-start worker",
  );
  wall += 5000;
  mono += 5000;
  child.respond(0, "late");
  const [result] = await outcome;
  expect(result.status).toBe("rejected");
  if (result.status === "rejected")
    expect(result.reason.message).toBe("deadline");
  expect(host!.state.pid).toBeNull();
  expect(host!.state.pending).toBe(0);
});
