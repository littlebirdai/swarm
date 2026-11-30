import { describe, expect, test } from "bun:test";
import type {
  TranscriptIngestFacade,
  TranscriptWatcherHandoffHost,
} from "@codecast/transcript-ingest";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { strictStub } from "./test-helpers/strictStub.js";
import {
  startTranscriptIngestLifecycle,
  type TranscriptIngestLifecycleDeps,
} from "./transcript-ingest-lifecycle.js";

const host = strictStub<TranscriptWatcherHandoffHost>("host");

function harness(
  overrides: Partial<TranscriptIngestLifecycleDeps> = {},
  intervalMs = 60_000,
) {
  const logs: string[] = [];
  const errors: string[] = [];
  const counts = { legacy: 0, heartbeats: 0 };
  const lifecycle = startTranscriptIngestLifecycle({
    load: async () => strictStub<TranscriptIngestFacade>("ingest"),
    drainLegacy: () => {
      counts.legacy++;
    },
    heartbeat: async () => {
      counts.heartbeats++;
    },
    intervalMs,
    log: (message) => logs.push(message),
    logError: (message, error) => errors.push(`${message}: ${error.message}`),
    ...overrides,
  });
  return { lifecycle, logs, errors, counts };
}

describe("transcript ingest lifecycle", () => {
  test("a failed service start is logged and the tick keeps the legacy drain", async () => {
    const { lifecycle, errors, counts } = harness({
      load: async () => {
        throw new Error("module missing");
      },
    });
    try {
      expect(await lifecycle.start(host)).toBeUndefined();
      expect(lifecycle.service).toBeUndefined();
      expect(errors).toEqual([
        "Transcript ingest service failed to start; watcher handoff is off: module missing",
      ]);
      lifecycle.tick();
      expect(counts).toEqual({ legacy: 1, heartbeats: 1 });
    } finally {
      await lifecycle.stop();
    }
  });

  test("a rejected drain is logged instead of escaping the tick", async () => {
    const { lifecycle, errors, counts } = harness({
      load: async () =>
        strictStub<TranscriptIngestFacade>("ingest", {
          drain: async () => {
            throw new Error("runtime disposed");
          },
          dispose: async () => {},
        }),
    });
    try {
      await lifecycle.start(host);
      lifecycle.tick();
      await pollUntil(() => errors.length === 1, "the drain failure log", {
        ms: 2_000,
      });
      expect(errors).toEqual([
        "Transcript ingest drain failed: runtime disposed",
      ]);
      expect(counts).toEqual({ legacy: 0, heartbeats: 1 });
    } finally {
      await lifecycle.stop();
    }
  });

  test("stop clears the tick, drops the service before dispose and survives a dispose failure", async () => {
    let seenDuringDispose: TranscriptIngestFacade | undefined | "unset" =
      "unset";
    let drains = 0;
    const box: { lifecycle?: { service: TranscriptIngestFacade | undefined } } =
      {};
    const { lifecycle, logs, counts } = harness(
      {
        load: async () =>
          strictStub<TranscriptIngestFacade>("ingest", {
            drain: async () => {
              drains++;
            },
            dispose: async () => {
              seenDuringDispose = box.lifecycle?.service;
              throw new Error("layer release failed");
            },
          }),
      },
      5,
    );
    box.lifecycle = lifecycle;
    await lifecycle.start(host);
    await pollUntil(() => drains >= 1, "the first drain tick", { ms: 2_000 });
    await lifecycle.stop();
    expect(seenDuringDispose).toBeUndefined();
    expect(lifecycle.service).toBeUndefined();
    expect(logs).toEqual([
      "Transcript ingest dispose failed: layer release failed",
    ]);
    const after = { drains, heartbeats: counts.heartbeats };
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect({ drains, heartbeats: counts.heartbeats }).toEqual(after);
    expect(counts.legacy).toBe(0);
  });

  test("a service that finishes loading after stop gave up waiting is disposed, not kept", async () => {
    let finishLoad!: (service: TranscriptIngestFacade) => void;
    let disposed = 0;
    const { lifecycle } = harness({
      load: () =>
        new Promise((resolve) => {
          finishLoad = resolve;
        }),
      stopStartWaitMs: 20,
    });
    const starting = lifecycle.start(host);
    await lifecycle.stop();
    finishLoad(
      strictStub<TranscriptIngestFacade>("ingest", {
        dispose: async () => {
          disposed++;
        },
      }),
    );
    expect(await starting).toBeUndefined();
    expect(lifecycle.service).toBeUndefined();
    expect(disposed).toBe(1);
  });

  test("start after stop returns at once without loading the service", async () => {
    let loads = 0;
    const { lifecycle } = harness({
      load: async () => {
        loads++;
        return strictStub<TranscriptIngestFacade>("ingest");
      },
    });
    await lifecycle.stop();
    expect(await lifecycle.start(host)).toBeUndefined();
    expect(loads).toBe(0);
  });

  test("stop waits for a start in flight and disposes the service it loads", async () => {
    let finishLoad!: () => void;
    let disposed = 0;
    const { lifecycle } = harness({
      load: () =>
        new Promise<TranscriptIngestFacade>((resolve) => {
          finishLoad = () =>
            resolve(
              strictStub<TranscriptIngestFacade>("ingest", {
                dispose: async () => {
                  disposed++;
                },
              }),
            );
        }),
    });
    const starting = lifecycle.start(host);
    let stopped = false;
    const stopping = lifecycle.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    finishLoad();
    await stopping;
    expect(disposed).toBe(1);
    expect(await starting).toBeUndefined();
    expect(lifecycle.service).toBeUndefined();
  });

  test("stop gives up on a start that never settles after its time limit", async () => {
    const { lifecycle, logs } = harness({
      load: () => new Promise<TranscriptIngestFacade>(() => {}),
      stopStartWaitMs: 20,
    });
    void lifecycle.start(host);
    const outcome = await Promise.race([
      lifecycle.stop().then(() => "stopped"),
      new Promise((resolve) => setTimeout(() => resolve("stalled"), 2_000)),
    ]);
    expect(outcome).toBe("stopped");
    expect(logs).toEqual([
      "Transcript ingest start did not settle within 20ms of stop",
    ]);
  });
});
