import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeWorkerBody } from "./workers/pool-wire.js";

test("a local deadline after returning a scan page closes its cursor before reporting the error", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pool-cursor-deadline-"));
  const entry = join(dir, "cursor-deadline.ts");
  const workerEntry = new URL("./daemon-pool.worker.ts", import.meta.url);
  let worker: Worker | undefined;
  try {
    await Bun.write(join(dir, "scan.jsonl"), "{}\n");
    await Bun.write(
      entry,
      `
      let expire;
      const schedule = globalThis.setTimeout;
      globalThis.setTimeout = (callback, ms, ...args) => {
        if (ms === 4321) expire = callback;
        return schedule(callback, ms, ...args);
      };
      const check = AbortSignal.prototype.throwIfAborted;
      AbortSignal.prototype.throwIfAborted = function () {
        const caller = new Error().stack?.split("\\n")[2];
        if (expire && caller?.includes("runRequest")) {
          expire();
          expire = undefined;
        }
        check.call(this);
      };
      await import(${JSON.stringify(workerEntry.href)});
    `,
    );
    worker = new Worker(entry);
    const messages = new ReadableStream({
      start(controller) {
        worker!.onmessage = (event) => controller.enqueue(event.data);
        worker!.onerror = (event) =>
          controller.error(event.error ?? event.message);
      },
    }).getReader();
    await messages.read();
    const startScan = (id: string, budgetMs: number) =>
      worker!.postMessage({
        type: "request",
        id,
        incarnation: 1,
        generation: 1,
        operation: "scan",
        body: encodeWorkerBody({
          action: "open",
          job: {
            name: "walk",
            root: dir,
            policy: { files: "jsonl" },
            stats: false,
          },
        }),
        budgetMs,
        requiredRedactionVersion: -1,
      });

    startScan("1.1", 5000);
    expect((await messages.read()).value).toMatchObject({
      type: "result",
      id: "1.1",
      openCursors: 1,
    });
    worker.postMessage({ type: "cancel", id: "1.1" });
    expect((await messages.read()).value).toEqual({
      type: "cancelAck",
      id: "1.1",
      openCursors: 0,
    });

    startScan("1.2", 4571);
    expect((await messages.read()).value).toEqual({
      type: "error",
      id: "1.2",
      code: "deadline",
      openCursors: 0,
    });
  } finally {
    worker?.terminate();
    await rm(dir, { recursive: true, force: true });
  }
});
