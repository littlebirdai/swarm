import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { workerEnv } from "./invocation.js";
import { FrameDecoder, type WorkerFrame } from "./protocol.js";

test("the real probe exits when the parent closes stdin", async () => {
  const entry = fileURLToPath(new URL("./probe-entry.ts", import.meta.url));
  const child = Bun.spawn([process.execPath, entry], {
    env: workerEnv(process.env),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    windowsHide: true,
    timeout: 10_000,
  });
  const reader = child.stdout.getReader();
  try {
    const decoder = new FrameDecoder();
    let frames: WorkerFrame[] = [];
    while (!frames.length) {
      const read = await reader.read();
      if (read.done) throw new Error("probe exited before sending a heartbeat");
      frames = decoder.push(read.value);
    }
    expect(frames).toContainEqual({
      v: 1,
      kind: "probe",
      type: "heartbeat",
      pid: child.pid,
    });
    child.stdin.end();
    await expect(child.exited).resolves.toBe(0);
  } finally {
    void reader.cancel().catch(() => {});
    if (child.exitCode === null) child.kill("SIGKILL");
  }
}, 15_000);
