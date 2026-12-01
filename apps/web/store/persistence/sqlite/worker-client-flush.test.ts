import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _resetSnapshotLedger } from "../../idb-collection-diff";
import type { WorkerSpawner } from "./protocol";
import { createSqliteWorkerClient } from "./worker-client";
import {
  createDiskWorkerSpawner,
  createFakeChannelTransport,
  createFakeEpochStore,
  diskEpochDirectories,
  createFakeJournal,
  createFakeLockAdapter,
  createTestAuth,
  patch,
  waitUntil,
} from "./__tests__/worker-testkit";

const tempDirs: string[] = [];

afterEach(() => {
  _resetSnapshotLedger();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("SQLite worker client flush ordering and post-purge writes", () => {
  test("keeps the first write buffered after purgeLocalCache when the next epoch attaches", async () => {
    const dir = tempDir("sqlite-post-purge-write-");
    const channelTransport = createFakeChannelTransport();
    const auth = createTestAuth("userA");
    const { spawner } = createDiskWorkerSpawner(dir, channelTransport);
    const client = createSqliteWorkerClient({
      auth,
      schemaVersion: 116,
      epochStore: createFakeEpochStore(),
      locks: createFakeLockAdapter(),
      channelTransport,
      spawnWorker: spawner,
      journal: createFakeJournal(),
      directories: diskEpochDirectories(dir),
      opfsSupported: () => true,
      workerTimeoutMs: 2000,
    });

    try {
      await client.loadCache(["sessions"]);
      client.writePatches([patch("sessions", "s1")], {
        sessions: { s1: { _id: "s1", updated_at: Date.now() } },
        pending: {},
      });
      await client.flushPersistence();

      await client.purgeLocalCache({ keepCurrentAccount: true });
      const s2 = { _id: "s2", updated_at: Date.now() };
      client.writePatches([patch("sessions", "s2")], {
        sessions: { s2 },
        pending: {},
      });
      await client.flushPersistence();

      const loaded = await client.loadCache(["sessions"]);
      expect(loaded?.sessions?.s2).toEqual(s2);
    } finally {
      client.close();
    }
  });

  test("replays in-flight batch before newer buffered batch on memory fallback", async () => {
    const dir = tempDir("sqlite-fallback-order-");
    const channelTransport = createFakeChannelTransport();
    const auth = createTestAuth("userA");
    const disk = createDiskWorkerSpawner(dir, channelTransport);
    let reportToOwner: ((data: unknown) => void) | null = null;
    let heldFlush: { epochId: string } | null = null;
    const spawner: WorkerSpawner = (epoch, onMessage, onError) => {
      const worker = disk.spawner(epoch, onMessage, onError);
      reportToOwner = onMessage;
      return {
        postMessage(message: unknown) {
          const req = message as {
            type?: string;
            op?: string;
            epochId: string;
          };
          if (req?.type === "request" && req.op === "flushBatch") {
            heldFlush = req;
            return;
          }
          worker.postMessage(message);
        },
        terminate: () => worker.terminate(),
      };
    };
    const client = createSqliteWorkerClient({
      auth,
      schemaVersion: 116,
      epochStore: createFakeEpochStore(),
      locks: createFakeLockAdapter(),
      channelTransport,
      spawnWorker: spawner,
      journal: createFakeJournal(),
      directories: diskEpochDirectories(dir),
      opfsSupported: () => true,
      workerTimeoutMs: 2000,
    });

    try {
      await client.loadCache(["sessions"]);
      const now = Date.now();
      client.writePatches([patch("sessions", "s0"), patch("sessions", "s1")], {
        sessions: {
          s0: { _id: "s0", title: "kept", updated_at: now },
          s1: { _id: "s1", title: "v1", updated_at: now },
        },
        pending: {},
      });
      const flushing = client.flushPersistence();
      await waitUntil(() => heldFlush !== null, 1000, "flush dispatched");

      client.writePatches([patch("sessions", "s1")], {
        sessions: { s1: { _id: "s1", title: "v2", updated_at: now + 1 } },
        pending: {},
      });
      reportToOwner!({
        type: "worker-opfs-missing",
        epochId: heldFlush!.epochId,
        workerId: "w-1",
        error: "Missing required OPFS APIs.",
      });
      await flushing;

      const loaded = await client.loadCache(["sessions"]);
      expect(
        (loaded?.sessions?.s1 as { title?: string } | undefined)?.title,
      ).toBe("v2");
      expect(
        (loaded?.sessions?.s0 as { title?: string } | undefined)?.title,
      ).toBe("kept");
    } finally {
      client.close();
    }
  });

  test("deleteInvalidatedDocDetails re-checks current(id) after activeWrite and keeps a reopened doc", async () => {
    const dir = tempDir("sqlite-delete-reopen-");
    const channelTransport = createFakeChannelTransport();
    const auth = createTestAuth("userA");
    const disk = createDiskWorkerSpawner(dir, channelTransport);
    let releaseFirstFlush!: () => void;
    let held = false;
    const spawner: WorkerSpawner = (epoch, onMessage, onError) => {
      const worker = disk.spawner(epoch, onMessage, onError);
      return {
        postMessage(message: unknown) {
          const req = message as { type?: string; op?: string };
          if (req?.type === "request" && req.op === "flushBatch" && !held) {
            held = true;
            releaseFirstFlush = () => worker.postMessage(message);
            return;
          }
          worker.postMessage(message);
        },
        terminate: () => worker.terminate(),
      };
    };
    const client = createSqliteWorkerClient({
      auth,
      schemaVersion: 116,
      epochStore: createFakeEpochStore(),
      locks: createFakeLockAdapter(),
      channelTransport,
      spawnWorker: spawner,
      journal: createFakeJournal(),
      directories: diskEpochDirectories(dir),
      opfsSupported: () => true,
      workerTimeoutMs: 2000,
    });

    try {
      await client.loadCache(["docDetails"]);
      client.writePatches([patch("docDetails", "d1")], {
        docDetails: {
          d1: { _id: "d1", workspace: "user:userA", content: "v1" },
        },
        pending: {},
      });
      const flush1 = client.flushPersistence();
      await waitUntil(() => held, 1000, "first flush held");

      let invalidated = true;
      const del = client.deleteInvalidatedDocDetails?.(
        ["d1"],
        () => invalidated,
      );
      await Promise.resolve();
      invalidated = false;
      client.writePatches([patch("docDetails", "d1")], {
        docDetails: {
          d1: { _id: "d1", workspace: "user:userA", content: "v2" },
        },
        pending: {},
      });
      releaseFirstFlush();
      const deleted = await del;
      await flush1;
      await client.flushPersistence();

      expect(deleted).toEqual([]);
      const loaded = await client.loadCache(["docDetails"]);
      expect(
        (loaded?.docDetails?.d1 as { content?: string } | undefined)?.content,
      ).toBe("v2");
    } finally {
      client.close();
    }
  });

  test("deleteInvalidatedDocDetails deletes a doc from memory when OPFS goes missing mid-delete", async () => {
    const dir = tempDir("sqlite-delete-fallback-memory-");
    const channelTransport = createFakeChannelTransport();
    const auth = createTestAuth("userA");
    const disk = createDiskWorkerSpawner(dir, channelTransport);
    let reportToOwner: ((data: unknown) => void) | null = null;
    let heldDelete: { epochId: string } | null = null;
    const spawner: WorkerSpawner = (epoch, onMessage, onError) => {
      const worker = disk.spawner(epoch, onMessage, onError);
      reportToOwner = onMessage;
      return {
        postMessage(message: unknown) {
          const req = message as {
            type?: string;
            op?: string;
            epochId: string;
          };
          if (req?.type === "request" && req.op === "deleteDocDetails") {
            heldDelete = req;
            return;
          }
          worker.postMessage(message);
        },
        terminate: () => worker.terminate(),
      };
    };
    const client = createSqliteWorkerClient({
      auth,
      schemaVersion: 116,
      epochStore: createFakeEpochStore(),
      locks: createFakeLockAdapter(),
      channelTransport,
      spawnWorker: spawner,
      journal: createFakeJournal(),
      directories: diskEpochDirectories(dir),
      opfsSupported: () => true,
      workerTimeoutMs: 2000,
    });

    try {
      await client.loadCache(["docDetails"]);
      const del = client.deleteInvalidatedDocDetails?.(["d1"], () => true);
      await waitUntil(() => heldDelete !== null, 1000, "delete dispatched");

      client.writePatches([patch("docDetails", "d1")], {
        docDetails: {
          d1: { _id: "d1", workspace: "user:userA", content: "replayed" },
        },
        pending: {},
      });
      reportToOwner!({
        type: "worker-opfs-missing",
        epochId: heldDelete!.epochId,
        workerId: "w-1",
        error: "Missing required OPFS APIs.",
      });
      const deleted = await del;

      expect(client.isMemoryFallback()).toBe(true);
      expect(deleted).toEqual(["d1"]);
      const loaded = await client.loadCache(["docDetails"]);
      expect(loaded?.docDetails?.d1).toBeUndefined();
    } finally {
      client.close();
    }
  });
});
