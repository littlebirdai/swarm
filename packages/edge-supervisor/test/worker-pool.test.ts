import { expect, test } from "bun:test";
import { startWorkerPool } from "../src/worker-pool-facade";
import type {
  WorkerThreadCallbacks,
  WorkerPoolSubmitInput,
} from "../src/worker-pool";

const body = new SharedArrayBuffer(0);
const input: WorkerPoolSubmitInput = {
  kind: "scan",
  operation: "ping",
  body,
  bodyBytes: 0,
  requiresRedaction: false,
  timeoutMs: 1000,
};
const pause = (ms = 1) => Bun.sleep(ms);

test("callbacks are queued behind spawn registration and a timed-out owner settles once", async () => {
  const sent: string[] = [];
  let ended = 0;
  const pool = await startWorkerPool({
    spawn(_slot, generation, callback) {
      callback.onMessage({ type: "ready", generation });
      return {
        push: (version) =>
          callback.onMessage({ type: "redactionAck", version }),
        send: (job) => {
          sent.push(job.id);
        },
        cancel: () => {},
        terminate: () => {
          ended++;
        },
      };
    },
  });
  try {
    await expect(pool.submit({ ...input, timeoutMs: 20 })).rejects.toThrow(
      "deadline",
    );
    expect(sent).toEqual(["1.1"]);
    expect(ended).toBe(1);
  } finally {
    await pool.close();
  }
});

test("a cancelling result holds capacity until acknowledgement and drain waits for it", async () => {
  let worker!: WorkerThreadCallbacks;
  let id: string | undefined;
  let cancel: string | undefined;
  const pool = await startWorkerPool({
    config: { maxInflightPerWorker: 1 },
    spawn(_slot, generation, callback) {
      worker = callback;
      callback.onMessage({ type: "ready", generation });
      return {
        push: (version) =>
          callback.onMessage({ type: "redactionAck", version }),
        send: (job) => {
          id = job.id;
        },
        cancel: (jobId) => {
          cancel = jobId;
        },
        terminate: () => {},
      };
    },
  });
  try {
    const signal = new AbortController();
    const first = pool.submit(input, signal.signal);
    const observed = first.catch(() => undefined);
    for (let tries = 0; !id && tries < 500; tries++) await pause();
    expect(id).toBe("1.1");
    signal.abort();
    await observed;
    for (let tries = 0; !cancel && tries < 500; tries++) await pause();
    expect(cancel).toBe(id);
    let drained = false;
    const drain = pool.drain().then(() => {
      drained = true;
    });
    worker.onMessage({ type: "result", body, id: id!, openCursors: 0 });
    await pause();
    expect(drained).toBe(false);
    worker.onMessage({ type: "cancelAck", id: id!, openCursors: 0 });
    await drain;
    expect((await pool.state()).status).toBe("stopped");
  } finally {
    await pool.close();
  }
});
