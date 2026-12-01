import { afterEach, describe, expect, test } from "bun:test";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _reopenForTests, db as dexie } from "../db";
import type { JournalBridge } from "./journal-bridge";
import { epochId } from "./protocol";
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
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("SQLite cache worker coordinator", () => {
  test("lock handover preserves persisted cache across holder close", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sqlite-handover-"));
    tempDirs.push(dir);
    const channelTransport = createFakeChannelTransport();
    const locks = createFakeLockAdapter();
    const epochStore = createFakeEpochStore();
    const auth = createTestAuth("userA");
    const sharedJournal = createFakeJournal();
    const spawned: string[] = [];
    const { spawner } = createDiskWorkerSpawner(dir, channelTransport, {
      onSpawn: (ep) => spawned.push(epochId(ep)),
    });

    const clientA = createSqliteWorkerClient({
      auth,
      schemaVersion: 115,
      epochStore,
      locks,
      channelTransport,
      spawnWorker: spawner,
      directories: diskEpochDirectories(dir),
      opfsSupported: () => true,
      journal: sharedJournal,
      workerTimeoutMs: 500,
    });
    const clientB = createSqliteWorkerClient({
      auth,
      schemaVersion: 115,
      epochStore,
      locks,
      channelTransport,
      spawnWorker: spawner,
      directories: diskEpochDirectories(dir),
      opfsSupported: () => true,
      journal: sharedJournal,
      workerTimeoutMs: 500,
    });

    try {
      const sid = "a".repeat(32);
      const row = { _id: sid, updated_at: Date.now() };
      await clientA.loadCache(["sessions", "syncMeta"]);
      clientA.writePatches([patch("sessions"), patch("syncMeta")], {
        sessions: { [sid]: row },
        syncMeta: { s: { cursor: 7 } },
      });
      await clientA.flushPersistence();

      expect(clientA.holdsLock()).toBe(true);
      expect(clientB.holdsLock()).toBe(false);

      const fromPeer = await clientB.loadCache(["sessions", "syncMeta"]);
      expect(fromPeer).toEqual({
        sessions: { [sid]: row },
        syncMeta: { s: { cursor: 7 } },
      });
      expect(spawned).toHaveLength(1);
      expect(clientB.holdsLock()).toBe(false);

      clientA.close();
      await waitUntil(() => clientB.holdsLock(), 1000, "clientB lock handover");
      expect(spawned).toHaveLength(2);
      expect(spawned[0]).toBe(spawned[1]);

      const afterHandover = await clientB.loadCache(["sessions", "syncMeta"]);
      expect(afterHandover).toEqual({
        sessions: { [sid]: row },
        syncMeta: { s: { cursor: 7 } },
      });
    } finally {
      clientA.close();
      clientB.close();
    }
  });

  test("peer reads and writes go through addressed BroadcastChannel without spawning a second worker", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sqlite-peer-"));
    tempDirs.push(dir);
    const channelTransport = createFakeChannelTransport();
    const locks = createFakeLockAdapter();
    const epochStore = createFakeEpochStore();
    const auth = createTestAuth("userA");
    const sharedJournal = createFakeJournal();
    let peerSpawned = 0;
    const { spawner: ownerSpawner } = createDiskWorkerSpawner(
      dir,
      channelTransport,
    );

    const clientA = createSqliteWorkerClient({
      auth,
      schemaVersion: 115,
      epochStore,
      locks,
      channelTransport,
      spawnWorker: ownerSpawner,
      directories: diskEpochDirectories(dir),
      opfsSupported: () => true,
      journal: sharedJournal,
      workerTimeoutMs: 500,
    });
    const clientB = createSqliteWorkerClient({
      auth,
      schemaVersion: 115,
      epochStore,
      locks,
      channelTransport,
      spawnWorker: () => {
        peerSpawned++;
        throw new Error("Peer should not spawn worker while lock is held");
      },
      directories: diskEpochDirectories(dir),
      opfsSupported: () => true,
      journal: sharedJournal,
      workerTimeoutMs: 500,
    });

    try {
      await clientA.loadCache(["sessions"]);
      const sid = "b".repeat(32);
      const row = { _id: sid, updated_at: Date.now(), title: "from-peer" };
      clientB.writePatches([patch("sessions")], { sessions: { [sid]: row } });
      await clientB.flushPersistence();

      expect(peerSpawned).toBe(0);
      expect(await clientA.loadCache(["sessions"])).toEqual({
        sessions: { [sid]: row },
      });
    } finally {
      clientA.close();
      clientB.close();
    }
  });

  test("worker no-answer timeout falls back to null on read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sqlite-timeout-"));
    tempDirs.push(dir);
    const channelTransport = createFakeChannelTransport();
    const locks = createFakeLockAdapter();
    const epochStore = createFakeEpochStore();
    const auth = createTestAuth("userA");
    const sharedJournal = createFakeJournal();

    let dropRpc = false;
    const { spawner } = createDiskWorkerSpawner(dir, channelTransport, {
      hangRpc: () => dropRpc,
    });
    const client = createSqliteWorkerClient({
      auth,
      schemaVersion: 115,
      epochStore,
      locks,
      channelTransport,
      spawnWorker: spawner,
      directories: diskEpochDirectories(dir),
      opfsSupported: () => true,
      journal: sharedJournal,
      workerTimeoutMs: 50,
    });

    try {
      await client.loadCache(["sessions"]);
      expect(client.holdsLock()).toBe(true);
      dropRpc = true;
      const start = Date.now();
      const result = await client.loadConversationMessages("conv-1");
      expect(result).toBeNull();
      expect(Date.now() - start).toBeLessThan(1000);
    } finally {
      client.close();
    }
  });

  test("sign-out purge advances epoch without waiting on a hung holder lock", async () => {
    const channelTransport = createFakeChannelTransport();
    const locks = createFakeLockAdapter();
    const epochStore = createFakeEpochStore({
      schemaVersion: 115,
      accountEpoch: 1,
      generation: 1,
      principal: "userA",
      updatedAt: 1,
    });
    const auth = createTestAuth("userA");
    const sharedJournal = createFakeJournal();

    const dir = mkdtempSync(join(tmpdir(), "sqlite-purge-lock-"));
    tempDirs.push(dir);
    const blockerAbort = new AbortController();
    void locks.request(
      "codecast-sqlite-lock:v115:a1:g1",
      blockerAbort.signal,
      () => new Promise<void>(() => {}),
    );

    const client = createSqliteWorkerClient({
      auth,
      schemaVersion: 115,
      epochStore,
      locks,
      channelTransport,
      spawnWorker: () => {
        throw new Error("Should not spawn worker for held lock");
      },
      directories: diskEpochDirectories(dir),
      opfsSupported: () => true,
      journal: sharedJournal,
      workerTimeoutMs: 500,
    });

    try {
      const start = Date.now();
      auth.setPrincipal(null);
      await client.purgeLocalCache({ reason: "sign-out" });
      expect(Date.now() - start).toBeLessThan(200);
      expect(epochStore.read()).toMatchObject({
        schemaVersion: 115,
        accountEpoch: 2,
        generation: 1,
        principal: null,
      });
    } finally {
      blockerAbort.abort();
      client.close();
    }
  });

  test("when OPFS is missing, cache stays in memory and journal stays in IndexedDB", async () => {
    await _reopenForTests({ indexedDB: new IDBFactory(), IDBKeyRange });
    const auth = createTestAuth("userA");
    const sharedJournal = createFakeJournal();
    let spawned = 0;
    const journal: JournalBridge = {
      owner: sharedJournal.owner,
      enqueueDispatch: async (entry) => {
        await dexie.dispatchOutbox.put({ ...entry, accountId: "userA" });
      },
      removeDispatch: async (id) => {
        await dexie.dispatchOutbox.delete(id);
      },
      loadOutbox: async () => dexie.dispatchOutbox.toArray(),
      outboxAccountId: () => "userA",
      persistPendingMessageChanges: () => {},
      loadJournalKeys: async (keys) => {
        const wanted = keys ? new Set(keys) : null;
        if (!wanted || wanted.has("pending")) {
          const rows = await dexie.pendingEntries.toArray();
          if (rows.length > 0) {
            return {
              pending: Object.fromEntries(
                rows.map(({ key, value }) => [key, value]),
              ),
            };
          }
        }
        return {};
      },
      writePendingEntries: async (patches, pending) => {
        if (!patches.some(({ path }) => path[0] === "pending")) return;
        const puts = Object.entries(pending ?? {}).map(([key, value]) => ({
          key,
          value,
        }));
        if (puts.length) await dexie.pendingEntries.bulkPut(puts);
      },
      purgeJournal: async () => {
        await dexie.pendingEntries.clear();
        await dexie.dispatchOutbox.clear();
      },
    };
    const client = createSqliteWorkerClient({
      auth,
      schemaVersion: 115,
      epochStore: createFakeEpochStore(),
      locks: null,
      channelTransport: null,
      spawnWorker: () => {
        spawned++;
        throw new Error("No worker expected when OPFS is missing");
      },
      opfsSupported: () => false,
      journal,
    });

    try {
      await client.loadCache(["sessions"]);
      expect(client.isMemoryFallback()).toBe(true);
      expect(spawned).toBe(0);

      const sid = "f".repeat(32);
      const row = { _id: sid, updated_at: Date.now() };
      client.writePatches([patch("sessions"), patch("pending")], {
        sessions: { [sid]: row },
        pending: { [`sessions:${sid}`]: { type: "exclude" } },
      });
      client.writeConversationMessages(
        "conv-mem",
        [{ _id: "m1", timestamp: 10 }],
        {
          hasMoreAbove: false,
        },
      );
      await client.enqueueDispatch({
        id: "outbox-1",
        action: "sendMessage",
        args: ["conv-mem", "hi"],
        ts: 1,
        accountId: "userA",
      });
      await client.flushPersistence();

      expect(await client.loadCache(["sessions", "pending"])).toEqual({
        sessions: { [sid]: row },
        pending: { [`sessions:${sid}`]: { type: "exclude" } },
      });
      expect(await client.loadConversationMessages("conv-mem")).toMatchObject({
        messages: [{ _id: "m1", timestamp: 10 }],
      });
      expect(await dexie.pendingEntries.get(`sessions:${sid}`)).toEqual({
        key: `sessions:${sid}`,
        value: { type: "exclude" },
      });
      expect(await client.loadOutbox()).toHaveLength(1);
    } finally {
      client.close();
      dexie.close();
    }
  });

  test("worker reporting OPFS missing falls back to memory cache", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sqlite-opfs-fallback-"));
    tempDirs.push(dir);
    const channelTransport = createFakeChannelTransport();
    const locks = createFakeLockAdapter();
    const epochStore = createFakeEpochStore();
    const auth = createTestAuth("userA");
    const sharedJournal = createFakeJournal();
    const { spawner } = createDiskWorkerSpawner(dir, channelTransport, {
      failOpfs: () => true,
    });
    const reasons: string[] = [];

    const client = createSqliteWorkerClient({
      auth,
      schemaVersion: 115,
      epochStore,
      locks,
      channelTransport,
      spawnWorker: spawner,
      directories: diskEpochDirectories(dir),
      opfsSupported: () => true,
      journal: sharedJournal,
      workerTimeoutMs: 500,
      onFallbackToMemory: (reason) => reasons.push(reason),
    });

    try {
      expect(await client.loadCache(["sessions"])).toBeNull();
      await waitUntil(
        () => client.isMemoryFallback(),
        1000,
        "OPFS missing triggers memory fallback",
      );
      expect(reasons.length).toBeGreaterThan(0);

      const sid = "1".repeat(32);
      const row = { _id: sid, updated_at: Date.now() };
      client.writePatches([patch("sessions")], { sessions: { [sid]: row } });
      await client.flushPersistence();
      expect(await client.loadCache(["sessions"])).toEqual({
        sessions: { [sid]: row },
      });
    } finally {
      client.close();
    }
  });
});
