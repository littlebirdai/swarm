import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _resetSnapshotLedger } from "../../idb-collection-diff";
import type { ChannelTransport, EpochStore, WorkerSpawner } from "./protocol";
import { createSqliteWorkerClient } from "./worker-client";
import {
  createDiskWorkerSpawner,
  createFakeChannelTransport,
  createFakeEpochStore,
  createFakeJournal,
  diskEpochDirectories,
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

function clientOptions(
  dir: string,
  overrides: {
    epochStore?: EpochStore;
    channelTransport?: ChannelTransport;
    spawnWorker?: WorkerSpawner;
    workerTimeoutMs?: number;
  } = {},
) {
  const channelTransport =
    overrides.channelTransport ?? createFakeChannelTransport();
  return {
    auth: createTestAuth("userA"),
    schemaVersion: 116,
    epochStore: overrides.epochStore ?? createFakeEpochStore(),
    locks: createFakeLockAdapter(),
    channelTransport,
    spawnWorker:
      overrides.spawnWorker ??
      createDiskWorkerSpawner(dir, channelTransport).spawner,
    directories: diskEpochDirectories(dir),
    opfsSupported: () => true,
    journal: createFakeJournal(),
    workerTimeoutMs: overrides.workerTimeoutMs ?? 2000,
  };
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("SQLite worker lifecycle", () => {
  test("an idle owner that moves to a newer generation keeps the new one working", async () => {
    const dir = tempDir("sqlite-switch-generation-");
    const epochStore = createFakeEpochStore();
    const client = createSqliteWorkerClient(clientOptions(dir, { epochStore }));

    try {
      await client.loadCache(["sessions", "syncMeta"]);
      await waitUntil(() => client.holdsLock(), 1000, "owner holds gen 1");
      const first = epochStore.read()!;
      epochStore.write({
        ...first,
        generation: 2,
        updatedAt: first.updatedAt + 1,
      });
      expect(await client.loadCache(["sessions"])).toBeNull();
      await waitUntil(
        () => client.currentEpoch()?.generation === 2 && client.holdsLock(),
        1000,
        "owner holds gen 2",
      );
      await delay(250);

      const sid = "s".repeat(32);
      const row = { _id: sid, updated_at: Date.now() };
      client.writePatches([patch("sessions", sid)], {
        sessions: { [sid]: row },
      });
      await client.flushPersistence();

      expect(await client.loadCache(["sessions"])).toEqual({
        sessions: { [sid]: row },
      });
      expect(epochStore.read()?.generation).toBe(2);
      expect(client.holdsLock()).toBe(true);
    } finally {
      client.close();
    }
  });

  test("close settles a request that waits for the worker and rotates nothing", async () => {
    const dir = tempDir("sqlite-close-waiter-");
    const channelTransport = createFakeChannelTransport();
    const epochStore = createFakeEpochStore();
    const client = createSqliteWorkerClient(
      clientOptions(dir, {
        epochStore,
        channelTransport,
        spawnWorker: createDiskWorkerSpawner(dir, channelTransport, {
          hang: () => true,
        }).spawner,
        workerTimeoutMs: 1500,
      }),
    );

    const started = Date.now();
    const loading = client.loadCache(["sessions"]);
    await waitUntil(() => epochStore.read() !== null, 1000, "epoch published");
    client.close();

    expect(await loading).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
    await delay(50);
    expect(epochStore.read()?.generation).toBe(1);
  });

  test("a closing message from another worker does not end the owner's drain", async () => {
    const dir = tempDir("sqlite-foreign-closing-");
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
    const disk = createDiskWorkerSpawner(dir, channelTransport);
    const ownerMessages = { send: null as ((data: unknown) => void) | null };
    const spawnWorker: WorkerSpawner = (epoch, onMessage, onError) => {
      ownerMessages.send ??= onMessage;
      return disk.spawner(epoch, onMessage, onError);
    };
    const options = {
      ...clientOptions(dir, { epochStore, channelTransport, spawnWorker }),
      locks,
    };
    const owner = createSqliteWorkerClient(options);
    const peer = createSqliteWorkerClient(options);

    try {
      await owner.loadCache(["sessions", "syncMeta"]);
      await waitUntil(() => owner.holdsLock(), 1000, "owner holds the lock");
      await peer.loadCache(["sessions", "syncMeta"]);
      const sid = "f".repeat(32);
      const row = { _id: sid, updated_at: Date.now() };
      peer.writePatches([patch("sessions", sid)], {
        sessions: { [sid]: row },
      });
      onPeerWrite.run = () => {
        owner.close();
        ownerMessages.send!({
          type: "worker-closing",
          workerId: "another-worker",
          epochId: "v116-a1-g1",
        });
      };
      await peer.flushPersistence();
      await waitUntil(() => peer.holdsLock(), 1000, "peer takes the lock");

      expect(epochStore.read()?.generation).toBe(1);
      expect(await peer.loadCache(["sessions"])).toEqual({
        sessions: { [sid]: row },
      });
    } finally {
      owner.close();
      peer.close();
    }
  });
});
