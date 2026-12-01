import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _resetSnapshotLedger } from "../../idb-collection-diff";
import type {
  CacheEpoch,
  ChannelTransport,
  EpochStore,
  LockAdapter,
  WorkerSpawner,
} from "./protocol";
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

function releasableLocks(): {
  locks: LockAdapter;
  acquisitions: () => number;
  releaseFirst: () => void;
} {
  let count = 0;
  let releaseFirst = () => {};
  const fallback = createFakeLockAdapter();
  return {
    acquisitions: () => count,
    releaseFirst: () => releaseFirst(),
    locks: {
      request(name, signal, onAcquired, mode) {
        if (!name.startsWith("codecast-sqlite-lock:"))
          return fallback.request(name, signal, onAcquired, mode);
        if (signal.aborted) return Promise.resolve();
        count++;
        const first = count === 1;
        return Promise.resolve()
          .then(() => {
            const held = onAcquired();
            if (!first) return held;
            return new Promise<void>((resolve) => {
              releaseFirst = resolve;
            });
          })
          .then(() => undefined);
      },
    },
  };
}

function swallowFirstRequest(
  inner: WorkerSpawner,
  op: string,
): {
  spawner: WorkerSpawner;
  swallowed: () => boolean;
} {
  let swallowed = false;
  return {
    swallowed: () => swallowed,
    spawner: (epoch, onMessage, onError) => {
      const worker = inner(epoch, onMessage, onError);
      return {
        postMessage(message: unknown) {
          const request = message as { type?: string; op?: string };
          if (!swallowed && request?.type === "request" && request.op === op) {
            swallowed = true;
            return;
          }
          worker.postMessage(message);
        },
        terminate: () => worker.terminate(),
      };
    },
  };
}

describe("SQLite worker client recovery", () => {
  test("a flush lost to lock loss starts the next generation and holds the sync cursor", async () => {
    const dir = tempDir("sqlite-lost-flush-");
    const channelTransport = createFakeChannelTransport();
    const epochStore = createFakeEpochStore();
    const { locks, acquisitions, releaseFirst } = releasableLocks();
    const disk = createDiskWorkerSpawner(dir, channelTransport);
    const { spawner: swallow, swallowed } = swallowFirstRequest(
      disk.spawner,
      "flushBatch",
    );
    const copying = Promise.withResolvers<void>();
    const releaseCopy = Promise.withResolvers<void>();
    const spawner: WorkerSpawner = (epoch, receive, fail) => {
      const worker = swallow(epoch, receive, fail);
      return {
        terminate: () => worker.terminate(),
        postMessage(message) {
          if (
            epoch.generation === 2 &&
            (message as { type?: string })?.type === "init"
          ) {
            copying.resolve();
            void releaseCopy.promise.then(() => worker.postMessage(message));
          } else worker.postMessage(message);
        },
      };
    };
    const client = createSqliteWorkerClient({
      auth: createTestAuth("userA"),
      schemaVersion: 116,
      epochStore,
      locks,
      channelTransport,
      spawnWorker: spawner,
      directories: diskEpochDirectories(dir),
      opfsSupported: () => true,
      journal: createFakeJournal(),
      workerTimeoutMs: 2000,
    });

    try {
      expect(await client.loadCache(["sessions", "syncMeta"])).toBeNull();
      const s1 = "1".repeat(32);
      const s2 = "2".repeat(32);
      const failedOnly = { _id: "failed-only", updated_at: Date.now() };
      const r1 = { _id: s1, updated_at: Date.now() };
      const r2 = { _id: s2, updated_at: Date.now() };

      client.writePatches(
        [
          patch("sessions", s1),
          patch("sessions", failedOnly._id),
          patch("syncMeta"),
        ],
        {
          sessions: { [s1]: r1, [failedOnly._id]: failedOnly },
          syncMeta: { cursor: 1 },
        },
      );
      const lost = client.flushPersistence();
      await waitUntil(swallowed, 1000, "first flush reaches the worker");
      const older = { _id: "older", updated_at: Date.now() };
      const newest = { ...r1, title: "new value" };
      client.writePatches(
        [patch("sessions", s1), patch("sessions", older._id)],
        {
          sessions: { [s1]: newest, [older._id]: older },
        },
      );
      releaseFirst();
      await lost;
      await copying.promise;
      client.writePatches([patch("sessions", s2)], { sessions: { [s2]: r2 } });
      releaseCopy.resolve();
      await waitUntil(
        () => acquisitions() >= 2 && client.holdsLock(),
        1000,
        "lock taken again",
      );
      expect(await client.loadCache(["sessions"])).toBeNull();
      expect(await client.loadCache(["sessions", "syncMeta"])).toBeNull();

      client.writePatches([patch("syncMeta")], {
        sessions: { [s1]: newest, [s2]: r2, [older._id]: older },
        syncMeta: { cursor: 2 },
      });
      await client.flushPersistence();

      expect(epochStore.read()?.generation).toBe(2);
      expect(client.currentEpoch()?.generation).toBe(2);
      expect(await client.loadCache(["sessions", "syncMeta"])).toEqual({
        sessions: {
          [s1]: newest,
          [s2]: r2,
          [older._id]: older,
          [failedOnly._id]: failedOnly,
        },
        syncMeta: { cursor: 2 },
      });
    } finally {
      releaseCopy.resolve();
      client.close();
    }
  });

  test("only a load that reads the sync cursor lets the window write it", async () => {
    const dir = tempDir("sqlite-cursor-bind-");
    const channelTransport = createFakeChannelTransport();
    const client = createSqliteWorkerClient({
      auth: createTestAuth("userA"),
      schemaVersion: 116,
      epochStore: createFakeEpochStore(),
      locks: createFakeLockAdapter(),
      channelTransport,
      spawnWorker: createDiskWorkerSpawner(dir, channelTransport).spawner,
      directories: diskEpochDirectories(dir),
      opfsSupported: () => true,
      journal: createFakeJournal(),
      workerTimeoutMs: 2000,
    });

    try {
      expect(await client.loadCache(["sessions"])).toBeNull();
      client.writePatches([patch("syncMeta")], { syncMeta: { cursor: 1 } });
      await client.flushPersistence();
      expect(await client.loadCache(["syncMeta"])).toBeNull();

      client.writePatches([patch("syncMeta")], { syncMeta: { cursor: 2 } });
      await client.flushPersistence();
      expect(await client.loadCache(["syncMeta"])).toEqual({
        syncMeta: { cursor: 2 },
      });
    } finally {
      client.close();
    }
  });

  test("a doc detail delete lost to lock loss starts the next generation", async () => {
    const dir = tempDir("sqlite-lost-delete-");
    const channelTransport = createFakeChannelTransport();
    const epochStore = createFakeEpochStore();
    const { locks, acquisitions, releaseFirst } = releasableLocks();
    const disk = createDiskWorkerSpawner(dir, channelTransport);
    const { spawner, swallowed } = swallowFirstRequest(
      disk.spawner,
      "deleteDocDetails",
    );
    const client = createSqliteWorkerClient({
      auth: createTestAuth("userA"),
      schemaVersion: 116,
      epochStore,
      locks,
      channelTransport,
      spawnWorker: spawner,
      directories: diskEpochDirectories(dir),
      opfsSupported: () => true,
      journal: createFakeJournal(),
      workerTimeoutMs: 2000,
    });

    try {
      await client.loadCache(["docDetails"]);
      const doc = { _id: "doc-revoked", workspace: "team:t", content: "Body" };
      client.writePatches([patch("docDetails", doc._id)], {
        docDetails: { [doc._id]: doc },
      });
      await client.flushPersistence();
      expect(await client.loadCache(["docDetails"])).toEqual({
        docDetails: { [doc._id]: doc },
      });

      const deleting = client.deleteInvalidatedDocDetails?.(
        [doc._id],
        () => true,
      );
      await waitUntil(swallowed, 1000, "delete reaches the worker");
      releaseFirst();
      expect(await deleting).toEqual([doc._id]);
      await waitUntil(
        () => acquisitions() >= 2 && client.holdsLock(),
        1000,
        "lock taken again",
      );

      expect(epochStore.read()?.generation).toBe(2);
      expect(await client.loadCache(["docDetails"])).toBeNull();
    } finally {
      client.close();
    }
  });

  test("an idle owner that closes lets a peer write finish on the same file", async () => {
    const dir = tempDir("sqlite-owner-close-");
    const transport = createFakeChannelTransport();
    const onPeerWrite = { run: null as (() => void) | null };
    const channelTransport: ChannelTransport = {
      open(name, onMessage) {
        return transport.open(name, (data) => {
          onMessage(data);
          const request = data as { type?: string; op?: string };
          if (request?.type !== "request" || request.op !== "flushBatch")
            return;
          const run = onPeerWrite.run;
          onPeerWrite.run = null;
          run?.();
        });
      },
    };
    const epochStore = createFakeEpochStore();
    const locks = createFakeLockAdapter();
    const auth = createTestAuth("userA");
    const { spawner } = createDiskWorkerSpawner(dir, channelTransport);
    const options = {
      auth,
      schemaVersion: 116,
      epochStore,
      locks,
      channelTransport,
      spawnWorker: spawner,
      directories: diskEpochDirectories(dir),
      opfsSupported: () => true,
      journal: createFakeJournal(),
      workerTimeoutMs: 2000,
    };
    const owner = createSqliteWorkerClient(options);
    const peer = createSqliteWorkerClient(options);

    try {
      await owner.loadCache(["sessions", "syncMeta"]);
      await waitUntil(() => owner.holdsLock(), 1000, "owner holds the lock");
      expect(await peer.loadCache(["sessions", "syncMeta"])).toBeNull();
      const sid = "p".repeat(32);
      const row = { _id: sid, updated_at: Date.now() };
      peer.writePatches([patch("sessions", sid), patch("syncMeta")], {
        sessions: { [sid]: row },
        syncMeta: { cursor: 7 },
      });
      onPeerWrite.run = () => owner.close();
      await peer.flushPersistence();
      expect(onPeerWrite.run).toBeNull();
      await waitUntil(() => peer.holdsLock(), 1000, "peer takes the lock");

      expect(epochStore.read()?.generation).toBe(1);
      expect(await peer.loadCache(["sessions", "syncMeta"])).toEqual({
        sessions: { [sid]: row },
        syncMeta: { cursor: 7 },
      });
    } finally {
      owner.close();
      peer.close();
    }
  });

  test("a flush cut off by an account switch writes nothing into the next account's memory cache", async () => {
    const dir = tempDir("sqlite-switch-fallback-");
    const channelTransport = createFakeChannelTransport();
    const auth = createTestAuth("userA");
    const disk = createDiskWorkerSpawner(dir, channelTransport, {
      failOpfs: () => auth.current() === "userB",
    });
    let reportToOwner: ((data: unknown) => void) | null = null;
    let heldFlush: { epochId: string } | null = null;
    const spawner: WorkerSpawner = (epoch, onMessage, onError) => {
      const worker = disk.spawner(epoch, onMessage, onError);
      reportToOwner = onMessage;
      return {
        postMessage(message: unknown) {
          const request = message as {
            type?: string;
            op?: string;
            epochId: string;
          };
          if (request?.type === "request" && request.op === "flushBatch") {
            heldFlush = request;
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
      directories: diskEpochDirectories(dir),
      opfsSupported: () => true,
      journal: createFakeJournal(),
      workerTimeoutMs: 2000,
    });

    try {
      await client.loadCache(["sessions"]);
      const rows = [{ _id: "m1", timestamp: 1, content: "Account A text" }];
      client.writeConversationMessages("conversation", rows, {
        hasMoreAbove: false,
      });
      const flushing = client.flushPersistence();
      await waitUntil(() => heldFlush !== null, 1000, "flush dispatched");

      auth.setPrincipal("userB");
      reportToOwner!({
        type: "worker-opfs-missing",
        epochId: heldFlush!.epochId,
        workerId: "w-1",
        error: "Missing required OPFS APIs.",
      });
      await flushing;

      await client.loadCache(["sessions"]);
      expect(client.isMemoryFallback()).toBe(true);
      expect(await client.loadConversationMessages("conversation")).toBeNull();
    } finally {
      client.close();
    }
  });

  for (const cutOff of ["account switch", "close"] as const) {
    test(`a doc detail delete cut off by ${cutOff} deletes nothing in the memory cache`, async () => {
      const dir = tempDir("sqlite-delete-fallback-");
      const channelTransport = createFakeChannelTransport();
      const auth = createTestAuth("userA");
      const disk = createDiskWorkerSpawner(dir, channelTransport, {
        failOpfs: () => auth.current() === "userB",
      });
      const owner = {
        report: null as ((data: unknown) => void) | null,
        held: null as { epochId: string } | null,
      };
      const spawner: WorkerSpawner = (epoch, onMessage, onError) => {
        const worker = disk.spawner(epoch, onMessage, onError);
        owner.report = onMessage;
        return {
          postMessage(message: unknown) {
            const request = message as {
              type?: string;
              op?: string;
              epochId: string;
            };
            if (
              request?.type === "request" &&
              request.op === "deleteDocDetails"
            ) {
              owner.held = request;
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
        directories: diskEpochDirectories(dir),
        opfsSupported: () => true,
        journal: createFakeJournal(),
        workerTimeoutMs: 2000,
      });

      try {
        await client.loadCache(["docDetails"]);
        const deleting = client.deleteInvalidatedDocDetails?.(
          ["doc-cut-off"],
          () => true,
        );
        await waitUntil(() => owner.held !== null, 1000, "delete dispatched");

        if (cutOff === "account switch") auth.setPrincipal("userB");
        owner.report!({
          type: "worker-opfs-missing",
          epochId: owner.held!.epochId,
          workerId: "w-1",
          error: "Missing required OPFS APIs.",
        });
        if (cutOff === "close") client.close();

        expect(await deleting).toEqual([]);
        await client.loadCache(["sessions"]);
        expect(client.isMemoryFallback()).toBe(cutOff !== "close");
      } finally {
        client.close();
      }
    });
  }

  test("a doc detail deleted while its write is buffered stays deleted", async () => {
    const dir = tempDir("sqlite-doc-delete-");
    const channelTransport = createFakeChannelTransport();
    const client = createSqliteWorkerClient({
      auth: createTestAuth("userA"),
      schemaVersion: 116,
      epochStore: createFakeEpochStore(),
      locks: createFakeLockAdapter(),
      channelTransport,
      spawnWorker: createDiskWorkerSpawner(dir, channelTransport).spawner,
      directories: diskEpochDirectories(dir),
      opfsSupported: () => true,
      journal: createFakeJournal(),
      workerTimeoutMs: 2000,
    });

    try {
      await client.loadCache(["docDetails"]);
      const kept = { _id: "doc-kept", workspace: "team:t", content: "Kept" };
      const gone = { _id: "doc-gone", workspace: "team:t", content: "Gone" };
      client.writePatches([patch("docDetails", "doc-gone")], {
        docDetails: { [gone._id]: gone },
      });
      expect(
        await client.deleteInvalidatedDocDetails?.(["doc-gone"], () => true),
      ).toEqual(["doc-gone"]);
      client.writePatches([patch("docDetails")], {
        docDetails: { [kept._id]: kept, [gone._id]: gone },
      });
      expect(
        await client.deleteInvalidatedDocDetails?.(["doc-gone"], () => true),
      ).toEqual(["doc-gone"]);
      await client.flushPersistence();

      expect(await client.loadCache(["docDetails"])).toEqual({
        docDetails: { [kept._id]: kept },
      });
    } finally {
      client.close();
    }
  });

  test("a rotation saves the next generation when the epoch record is missing", async () => {
    const dir = tempDir("sqlite-missing-epoch-");
    const channelTransport = createFakeChannelTransport();
    const stored = createFakeEpochStore();
    let hideNextRead = false;
    const epochStore: EpochStore = {
      read() {
        if (hideNextRead) {
          hideNextRead = false;
          return null;
        }
        return stored.read();
      },
      write: (epoch: CacheEpoch) => stored.write(epoch),
      subscribe: stored.subscribe,
    };
    let activeDb: Database | null = null;
    const client = createSqliteWorkerClient({
      auth: createTestAuth("userA"),
      schemaVersion: 116,
      epochStore,
      locks: createFakeLockAdapter(),
      channelTransport,
      spawnWorker: createDiskWorkerSpawner(dir, channelTransport, {
        beforeOpen: (db) => {
          activeDb = db;
        },
      }).spawner,
      directories: diskEpochDirectories(dir),
      opfsSupported: () => true,
      journal: createFakeJournal(),
      workerTimeoutMs: 2000,
    });

    try {
      await client.loadCache(["sessions"]);
      expect(stored.read()?.generation).toBe(1);
      activeDb!.exec("PRAGMA query_only = ON");
      const sid = "a".repeat(32);
      client.writePatches([patch("sessions", sid)], {
        sessions: { [sid]: { _id: sid, updated_at: Date.now() } },
      });
      const flushing = client.flushPersistence();
      hideNextRead = true;
      await flushing;
      await waitUntil(
        () => client.currentEpoch()?.generation === 2 && client.holdsLock(),
        1000,
        "rotated to generation 2",
      );

      expect(stored.read()?.generation).toBe(2);
    } finally {
      client.close();
    }
  });

  test.each(["cold", "ready"] as const)(
    "serializes a held flush, another flush and a delete from %s",
    async (boot) => {
      const dir = mkdtempSync(join(tmpdir(), "swarm-sqlite-serial-"));
      const auth = createTestAuth("userA");
      const epochStore = createFakeEpochStore();
      const channels = createFakeChannelTransport();
      const locks = createFakeLockAdapter();
      const spawner = createDiskWorkerSpawner(dir, channels);
      let inFlightFlushCount = 0;
      let maxConcurrentFlushes = 0;
      const opOrder: string[] = [];
      let releaseFirst: (() => void) | undefined;
      let sentWhileBlocked = false;
      let held = false;

      const client = createSqliteWorkerClient({
        auth,
        schemaVersion: 116,
        epochStore,
        locks,
        channelTransport: channels,
        spawnWorker: (epoch, onMsg, onErr) => {
          const handle = spawner.spawner(
            epoch,
            (data) => {
              const msg = data as { type?: string };
              if (msg.type === "response")
                inFlightFlushCount = Math.max(0, inFlightFlushCount - 1);
              onMsg(data);
            },
            onErr,
          );
          return {
            postMessage(data) {
              const msg = data as { type?: string; op?: string };
              if (msg.type === "request" && msg.op) {
                opOrder.push(msg.op);
                if (held) sentWhileBlocked = true;
                if (msg.op === "flushBatch") {
                  inFlightFlushCount++;
                  maxConcurrentFlushes = Math.max(
                    maxConcurrentFlushes,
                    inFlightFlushCount,
                  );
                }
              }
              if (!releaseFirst && msg.op === "flushBatch") {
                held = true;
                releaseFirst = () => {
                  held = false;
                  handle.postMessage(data);
                };
                return;
              }
              handle.postMessage(data);
            },
            terminate: () => handle.terminate(),
          };
        },
        journal: createFakeJournal(),
        directories: diskEpochDirectories(dir),
        opfsSupported: () => true,
        workerTimeoutMs: 500,
      });

      try {
        if (boot === "ready") await client.loadCache(["docDetails"]);
        const doc1 = { _id: "d1", workspace: "user:userA", content: "v1" };
        client.writePatches([patch("docDetails", "d1")], {
          docDetails: { d1: doc1 },
          pending: {},
        });
        const flush1 = client.flushPersistence();
        if (boot === "ready") await waitUntil(() => held);

        client.writePatches([patch("sessions", "s2")], {
          sessions: { s2: { _id: "s2", updated_at: Date.now() } },
          pending: {},
        });
        const flush2 = client.flushPersistence();
        const del = client.deleteInvalidatedDocDetails?.(["d1"], () => true);

        await waitUntil(() => held);
        await Bun.sleep(10);
        expect(sentWhileBlocked).toBe(false);
        releaseFirst?.();
        await Promise.all([flush1, flush2, del]);
        expect(maxConcurrentFlushes).toBe(1);
        expect(opOrder.at(-1)).toBe("deleteDocDetails");
        const loaded = await client.loadCache(["docDetails"]);
        expect(loaded?.docDetails?.d1).toBeUndefined();
      } finally {
        if (held) releaseFirst?.();
        client.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test("memory fallback clears on sign-out, gates persistedDocDetailWorkspace, and re-checks principal after await", async () => {
    const auth = createTestAuth("userA");
    const epochStore = createFakeEpochStore();
    const client = createSqliteWorkerClient({
      auth,
      schemaVersion: 116,
      epochStore,
      locks: null,
      channelTransport: null,
      spawnWorker: () => ({ postMessage: () => {}, terminate: () => {} }),
      journal: createFakeJournal(),
      opfsSupported: () => false,
    });

    try {
      await client.loadCache(["docDetails"]);
      client.writePatches([patch("docDetails", "d1")], {
        docDetails: {
          d1: { _id: "d1", workspace: "user:userA", content: "secret" },
        },
        pending: {},
      });
      expect(client.persistedDocDetailWorkspace?.("d1")).toBe("user:userA");

      auth.setPrincipal("userB");
      expect(client.persistedDocDetailWorkspace?.("d1")).toBeUndefined();

      auth.setPrincipal(null);
      expect(await client.loadCache(["docDetails"])).toBeNull();

      auth.setPrincipal("userA");
      expect(
        (await client.loadCache(["docDetails"]))?.docDetails,
      ).toBeUndefined();
    } finally {
      client.close();
    }
  });
});
