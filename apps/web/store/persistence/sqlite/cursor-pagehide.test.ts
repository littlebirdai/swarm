import { expect, test } from "bun:test";
import { replaceGlobals } from "../../../test-helpers/globals";
import { createSqliteWorkerClient } from "./worker-client";
import {
  clientOptions,
  createWorkerTap,
  removeTempDirs,
  tapSpawner,
  tempDir,
} from "./__tests__/client-harness";
import { patch, waitUntil } from "./__tests__/worker-testkit";
import type { ConnectionState } from "./connection-machine";

test("a timed-out pagehide invalidates backing even when resume reopens the same file", async () => {
  const window = new EventTarget();
  const restore = replaceGlobals({ window });
  const tap = createWorkerTap();
  const phases: ConnectionState["kind"][] = [];
  const retryEligibility: boolean[] = [];
  const options = clientOptions(tempDir("sqlite-pagehide-cursor-"), {
    onConnectionState: (state) => phases.push(state.kind),
  });
  const client = createSqliteWorkerClient({
    ...options,
    journal: {
      ...options.journal,
      setRetryEligible(value) {
        if (retryEligibility.at(-1) !== value) retryEligibility.push(value);
      },
    },
    spawnWorker: tapSpawner(options.spawnWorker, tap),
  });
  try {
    await client.loadCache(["syncMeta"]);
    client.writePatches([patch("syncMeta")], { syncMeta: { cursor: 4 } });
    await client.flushPersistence();
    expect(await client.loadCache(["syncMeta"])).toEqual({
      syncMeta: { cursor: 4 },
    });
    const epoch = client.currentEpoch();
    const row = { _id: "session", updated_at: Date.now() };
    tap.dropRequest = (_epoch, op) => op === "flushBatch";
    client.writePatches([patch("sessions", row._id), patch("syncMeta")], {
      sessions: { session: row },
      syncMeta: { cursor: 5 },
    });
    const flushing = client.flushPersistence();
    await waitUntil(() => tap.events.includes("g1:dropped:flushBatch"));
    window.dispatchEvent(new Event("pagehide"));
    expect(phases.at(-1)).toBe("draining");
    window.dispatchEvent(new Event("pageshow"));
    window.dispatchEvent(new Event("pagehide"));
    await waitUntil(() => phases.at(-1) === "cold");
    await flushing;
    expect(phases).toContain("draining");
    expect(await client.loadCache(["syncMeta"])).toBeNull();
    expect(phases.at(-1)).toBe("cold");
    expect(client.holdsLock()).toBe(false);

    tap.dropRequest = undefined;
    window.dispatchEvent(new Event("pageshow"));
    await client.loadCache(["sessions"]);
    expect(client.currentEpoch()).toEqual(epoch);
    expect(retryEligibility).toEqual([false, true, false, true]);
    await client.flushPersistence();
    expect(await client.loadCache(["sessions", "syncMeta"])).toEqual({
      sessions: { session: row },
      syncMeta: { cursor: 4 },
    });
  } finally {
    await client.close();
    restore();
    removeTempDirs();
  }
});
