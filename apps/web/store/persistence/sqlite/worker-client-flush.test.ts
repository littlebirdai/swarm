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
  test("a second flush waits behind the first SQLite request", async () => {
    const dir = tempDir("sqlite-serial-flush-");
    const channelTransport = createFakeChannelTransport();
    const disk = createDiskWorkerSpawner(dir, channelTransport);
    let release: (() => void) | undefined;
    let requests = 0;
    const spawnWorker: WorkerSpawner = (epoch, onMessage, onError) => {
      const worker = disk.spawner(epoch, onMessage, onError);
      return {
        postMessage(message: unknown) {
          const req = message as { type?: string; op?: string };
          if (req.type === "request" && req.op === "flushBatch") {
            requests++;
            if (requests === 1) {
              release = () => worker.postMessage(message);
              return;
            }
          }
          worker.postMessage(message);
        },
        terminate: () => worker.terminate(),
      };
    };
    const client = createSqliteWorkerClient({
      auth: createTestAuth("userA"),
      schemaVersion: 116,
      epochStore: createFakeEpochStore(),
      locks: createFakeLockAdapter(),
      channelTransport,
      spawnWorker,
      journal: createFakeJournal(),
      directories: diskEpochDirectories(dir),
      opfsSupported: () => true,
    });
    try {
      await client.loadCache(["sessions"]);
      const now = Date.now();
      const first = { _id: "first", updated_at: now };
      const second = { _id: "second", updated_at: now };
      client.writePatches([patch("sessions", first._id)], {
        sessions: { first },
      });
      const firstFlush = client.flushPersistence();
      await waitUntil(() => release !== undefined, 1000, "first SQLite flush");
      client.writePatches([patch("sessions", second._id)], {
        sessions: { second },
      });
      const secondFlush = client.flushPersistence();
      await client.loadCache(["sessions"]);
      expect(requests).toBe(1);
      release!();
      release = undefined;
      await Promise.all([firstFlush, secondFlush]);
      expect((await client.loadCache(["sessions"]))?.sessions).toEqual({
        first,
        second,
      });
    } finally {
      release?.();
      await client.close();
    }
  });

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

  test.each(["opfs-missing", "quota response"] as const)(
    "replays in-flight batch before newer buffered batch on memory fallback from %s",
    async (failure) => {
      const dir = tempDir("sqlite-fallback-order-");
      const channelTransport = createFakeChannelTransport();
      const auth = createTestAuth("userA");
      const disk = createDiskWorkerSpawner(dir, channelTransport);
      let reportToOwner: ((data: unknown) => void) | null = null;
      let heldFlush: { id: string; epochId: string } | null = null;
      const spawner: WorkerSpawner = (epoch, onMessage, onError) => {
        const worker = disk.spawner(epoch, onMessage, onError);
        reportToOwner = onMessage;
        return {
          postMessage(message: unknown) {
            const req = message as {
              type?: string;
              op?: string;
              id: string;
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
        client.writePatches(
          [patch("sessions", "s0"), patch("sessions", "s1")],
          {
            sessions: {
              s0: { _id: "s0", title: "kept", updated_at: now },
              s1: { _id: "s1", title: "v1", updated_at: now },
            },
            pending: {},
          },
        );
        const flushing = client.flushPersistence();
        await waitUntil(() => heldFlush !== null, 1000, "flush dispatched");

        client.writePatches([patch("sessions", "s1")], {
          sessions: { s1: { _id: "s1", title: "v2", updated_at: now + 1 } },
          pending: {},
        });
        client.setHydrating(true);
        reportToOwner!(
          failure === "opfs-missing"
            ? {
                type: "worker-opfs-missing",
                epochId: heldFlush!.epochId,
                workerId: "w-1",
                error: "Missing required OPFS APIs.",
              }
            : {
                type: "response",
                id: heldFlush!.id,
                epochId: heldFlush!.epochId,
                workerId: "w-1",
                ok: false,
                error: "SQLite disk full",
                code: "quota-exceeded",
              },
        );
        await flushing;
        client.setHydrating(false);
        expect(client.isMemoryFallback()).toBe(true);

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
    },
  );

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

test("an unencodable batch sends no flush RPC and does not poison the new generation", async () => {
  const dir = tempDir("sqlite-poison-batch-");
  const channelTransport = createFakeChannelTransport();
  const epochStore = createFakeEpochStore();
  const { spawner } = createDiskWorkerSpawner(dir, channelTransport);
  const flushes: unknown[] = [];
  const client = createSqliteWorkerClient({
    auth: createTestAuth("userA"),
    schemaVersion: 116,
    epochStore,
    locks: createFakeLockAdapter(),
    channelTransport,
    spawnWorker(epoch, receive, crash) {
      const worker = spawner(epoch, receive, crash);
      return {
        terminate: () => worker.terminate(),
        postMessage(message) {
          if ((message as { op?: string }).op === "flushBatch")
            flushes.push(message);
          worker.postMessage(message);
        },
      };
    },
    journal: createFakeJournal(),
    directories: diskEpochDirectories(dir),
    opfsSupported: () => true,
  });
  try {
    await client.loadCache(["sessions"]);
    client.writePatches([patch("sessions", "bad"), patch("sessions", "good")], {
      sessions: {
        bad: { _id: "bad", data: 1n, updated_at: Date.now() },
        good: { _id: "good", updated_at: Date.now() },
      },
    });
    await client.flushPersistence();
    await waitUntil(
      () => client.holdsLock() && epochStore.read()?.generation === 2,
    );
    expect(flushes).toEqual([]);
    expect(await client.loadCache(["sessions"])).toBeNull();
    const clean = { _id: "clean", updated_at: Date.now() };
    client.writePatches([patch("sessions", clean._id)], {
      sessions: { clean },
    });
    await client.flushPersistence();
    expect(await client.loadCache(["sessions"])).toEqual({
      sessions: { clean },
    });
    expect(flushes).toHaveLength(1);
  } finally {
    await client.close();
  }
});

test.each(["SQLite", "memory"])(
  "reset retains an unsent buffered row in %s",
  async (mode) => {
    const dir = tempDir("sqlite-reset-capture-");
    const channelTransport = createFakeChannelTransport();
    const sql = mode === "SQLite";
    const remembered = { _id: "remembered", updated_at: Date.now() };
    const client = createSqliteWorkerClient({
      auth: createTestAuth("userA"),
      schemaVersion: 116,
      epochStore: createFakeEpochStore(),
      locks: createFakeLockAdapter(),
      channelTransport,
      spawnWorker: createDiskWorkerSpawner(dir, channelTransport).spawner,
      journal: createFakeJournal(),
      directories: diskEpochDirectories(dir),
      opfsSupported: () => sql,
      cursorState: () => ({
        host: false,
        evicted: new Set(),
        state: {
          currentUser: { _id: "userA" },
          sessions: { remembered },
        },
      }),
    });
    try {
      await client.loadCache(["sessions"]);
      const draft = { _id: "draft", updated_at: Date.now() };
      const server = { _id: "s".repeat(32), updated_at: Date.now() };
      client.writePatches(
        [patch("sessions", draft._id), patch("sessions", server._id)],
        {
          sessions: { [draft._id]: draft, [server._id]: server },
        },
      );
      await client.purgeLocalCache({ reason: "reset" });
      expect(await client.loadCache(["sessions"])).toEqual({
        sessions: { draft, remembered },
      });
    } finally {
      await client.close();
    }
  },
);
