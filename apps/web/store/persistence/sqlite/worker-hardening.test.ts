import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _hydrating } from "../hydration";
import {
  addressedChannelName,
  epochChannelName,
  epochId,
  type CacheEpoch,
  type ChannelTransport,
  type WorkerSpawner,
} from "./protocol";
import type { SqliteDriver } from "./schema";
import { createSqliteWorkerClient } from "./worker-client";
import { createSqliteWorkerHost } from "./worker-host";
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

describe("SQLite cache worker hardening", () => {
  test("host.start returns false on openDatabase error", async () => {
    const transport = createFakeChannelTransport();
    const announcements: unknown[] = [];
    const host = createSqliteWorkerHost({
      workerId: "w-fail",
      epoch: {
        schemaVersion: 115,
        accountEpoch: 1,
        generation: 1,
        principal: "userA",
        updatedAt: 1,
      },
      channelTransport: transport,
      openDatabase: async () => {
        throw new Error("Missing required OPFS APIs.");
      },
      postToOwner: (msg) => announcements.push(msg),
    });

    expect(await host.start()).toBe(false);
    expect(
      announcements.some((m: any) => m.type === "worker-opfs-missing"),
    ).toBe(true);
  });

  test("a worker crash rotates the shared file and both clients read committed rows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sqlite-abrupt-kill-"));
    tempDirs.push(dir);
    const channelTransport = createFakeChannelTransport();
    const epochStore = createFakeEpochStore();
    const disk = createDiskWorkerSpawner(dir, channelTransport);
    let crash: ((reason: string) => void) | undefined;
    const spawner: WorkerSpawner = (epoch, onMessage, onError) => {
      if (epoch.generation === 1) crash = onError;
      return disk.spawner(epoch, onMessage, onError);
    };
    const options = {
      auth: createTestAuth("userA"),
      schemaVersion: 116,
      epochStore,
      locks: createFakeLockAdapter(),
      channelTransport,
      spawnWorker: spawner,
      directories: diskEpochDirectories(dir),
      opfsSupported: () => true,
      journal: createFakeJournal(),
    };
    const owner = createSqliteWorkerClient(options);
    const peer = createSqliteWorkerClient(options);
    try {
      await owner.loadCache(["sessions"]);
      const id = "f".repeat(32);
      const row = { _id: id, updated_at: Date.now() };
      owner.writePatches([patch("sessions", id)], { sessions: { [id]: row } });
      await owner.flushPersistence();
      expect(await peer.loadCache(["sessions"])).toEqual({
        sessions: { [id]: row },
      });

      crash!("Worker terminated");
      await waitUntil(
        () => owner.holdsLock() && epochStore.read()?.generation === 2,
      );
      await waitUntil(() => peer.currentEpoch()?.generation === 2);
      expect(await peer.loadCache(["sessions"])).toEqual({
        sessions: { [id]: row },
      });
    } finally {
      await owner.close();
      await peer.close();
    }
  });

  test("host validates requests, rejects forged ops and wrong principals, and caps peerOutboxes", async () => {
    const transport = createFakeChannelTransport();
    const epoch: CacheEpoch = {
      schemaVersion: 115,
      accountEpoch: 1,
      generation: 1,
      principal: "userA",
      updatedAt: 1,
    };
    const eId = epochId(epoch);
    const baseChannel = epochChannelName(epoch);
    const workerId = "w-sec";
    let openChannels = 0;

    const trackedTransport: ChannelTransport = {
      open(name, onMessage) {
        openChannels++;
        const ep = transport.open(name, onMessage);
        return {
          post: (data) => ep.post(data),
          close: () => {
            openChannels--;
            ep.close();
          },
        };
      },
    };

    const { Database } = await import("bun:sqlite");
    const rawDb = new Database(":memory:");
    const driver: SqliteDriver = {
      exec: (sql) => rawDb.exec(sql),
      prepare<Row>(sql: string) {
        const q = rawDb.query<Row, any[]>(sql);
        return {
          get: (...params) => q.get(...params) ?? null,
          all: (...params) => q.all(...params),
          run: (...params) => q.run(...params),
          finalize() {
            q.finalize();
          },
        };
      },
      transaction: (body) => rawDb.transaction(body),
    };

    const host = createSqliteWorkerHost({
      workerId,
      epoch,
      channelTransport: trackedTransport,
      openDatabase: async () => ({
        driver,
        close: () => rawDb.close(),
      }),
      postToOwner: () => {},
    });

    expect(await host.start()).toBe(true);

    const replies: any[] = [];
    const peerReplyChannel = trackedTransport.open(
      addressedChannelName(baseChannel, "attacker"),
      (data) => replies.push(data),
    );
    const workerInbox = trackedTransport.open(
      addressedChannelName(baseChannel, workerId),
      () => {},
    );

    workerInbox.post({
      type: "request",
      id: "r0",
      replyTo: "attacker",
      epochId: "v115-a0-g0",
      principal: "userA",
      op: "ping",
      payload: {},
    });
    workerInbox.post({
      type: "request",
      id: "r1",
      replyTo: "attacker",
      epochId: eId,
      principal: "userB",
      op: "purgeLocalCache",
      payload: {},
    });
    workerInbox.post({
      type: "request",
      id: "r2",
      replyTo: "attacker",
      epochId: eId,
      principal: "userA",
      op: "bogusOp",
      payload: {},
    });
    workerInbox.post({
      type: "request",
      id: "r3",
      replyTo: "attacker",
      epochId: eId,
      principal: "userA",
      op: "loadConversationMessages",
      payload: { bad: 123 },
    });

    await waitUntil(() => replies.length === 4, 1000, "four error replies");
    expect(replies.map((r) => r.ok)).toEqual([false, false, false, false]);
    expect(replies.map((r) => r.code)).toEqual([
      "epoch-mismatch",
      "internal",
      "internal",
      "internal",
    ]);

    for (let i = 0; i < 20; i++) {
      workerInbox.post({
        type: "request",
        id: `cap-${i}`,
        replyTo: `peer-${i}`,
        epochId: eId,
        principal: "userA",
        op: "ping",
        payload: {},
      });
    }
    await waitUntil(() => openChannels <= 21, 1000, "peer outboxes capped");
    expect(openChannels).toBeLessThanOrEqual(21);

    peerReplyChannel.close();
    workerInbox.close();
    await host.close();
  });
});
