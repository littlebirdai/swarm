import {
  createScopeCommitQueue,
  type ScopeDiskCommit,
} from "../../scope-commit";
import { clientOptions } from "./__tests__/client-harness";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _resetSnapshotLedger } from "../../idb-collection-diff";
import type { WorkerSpawner } from "./protocol";
import { createSqliteWorkerClient } from "./worker-client";
import { buildFlushPayload, recordKnownState } from "./patch-payload";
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

test("SQLite writes back a deleted row when the outbox gains protection during a commit", async () => {
  const journal = createFakeJournal();
  journal.loadOutboxStrict = journal.loadOutbox;
  const client = createSqliteWorkerClient(
    clientOptions(tempDir("sqlite-scope-"), { journal }),
  );
  const storage = client.scopeStorage!;
  const scope = "project:one";
  const id = "a".repeat(32);
  const rowKey = "tasks:" + id;
  const row = { _id: id, short_id: "ct-1" };
  const fence = () => true;
  const protect = () => new Set<string>();
  const keys = () => [rowKey];
  try {
    const settled: ScopeDiskCommit = {
      scope,
      mode: "settle",
      cursor: { position: 1, v: 1 },
      rows: [{ collection: "tasks", id, row }],
    };
    await storage.commit(settled, fence, keys, protect);
    const remove: ScopeDiskCommit = {
      scope,
      mode: "delta",
      cursor: { position: 2, v: 1 },
      rows: [{ collection: "tasks", id, row: null }],
    };
    const visible: unknown[] = [];
    await createScopeCommitQueue()(remove, {
      current: fence,
      canPersist: fence,
      readProtection: protect,
      write: (input, current) =>
        storage.commit(input, current, keys, protect, fence),
      apply(result) {
        visible.push(result.rows[0]?.row);
        journal.outbox.push({ id: "peer-entry", accountId: "userA" });
      },
      applyRecheck(result) {
        visible.push(result.rows[0]?.row);
      },
    });
    expect(visible).toEqual([null, row]);
    expect((await storage.loadReplica(fence)).rows.tasks?.[id]).toEqual(row);
    expect((await storage.loadRecords(fence)).deferred[rowKey]).toMatchObject({
      scope,
      id,
      collection: "tasks",
      reason: "pruned",
    });
  } finally {
    await client.close();
  }
});

describe("SQLite worker client flush ordering and post-purge writes", () => {
  test("worker deletion clears the durable transcript and navigator after buffered writes", async () => {
    const dir = tempDir("sqlite-transcript-delete-");
    const channelTransport = createFakeChannelTransport();
    const disk = createDiskWorkerSpawner(dir, channelTransport);
    let authEpoch = 0;
    const client = createSqliteWorkerClient({
      auth: { ...createTestAuth("userA"), epoch: () => authEpoch },
      schemaVersion: 116,
      epochStore: createFakeEpochStore(),
      locks: createFakeLockAdapter(),
      channelTransport,
      spawnWorker: disk.spawner,
      journal: createFakeJournal(),
      directories: diskEpochDirectories(dir),
      opfsSupported: () => true,
    });
    const message = { _id: "message", timestamp: Date.now() };
    try {
      for (const id of ["revoked", "retained", "reopened"]) {
        client.writeConversationMessages(id, [message], {});
        client.writeConversationUserMessages(id, [message]);
      }
      await client.flushPersistence();
      expect(await client.loadConversationMessages("revoked")).toMatchObject({
        messages: [message],
        userMessages: [message],
      });

      const staleDeletion = client.deleteConversationMessages(["retained"]);
      authEpoch++;
      await staleDeletion;
      client.writeConversationMessages("revoked", [message], {});
      const deletion = client.deleteConversationMessages([
        "revoked",
        "reopened",
      ]);
      client.writeConversationUserMessages("reopened", [message]);
      await deletion;

      const db = disk.openDbs[0]!;
      expect(
        db
          .query(
            "SELECT conversation_id FROM message_rows ORDER BY conversation_id",
          )
          .all(),
      ).toEqual([{ conversation_id: "retained" }]);
      expect(
        db.query("SELECT id FROM conversation_meta ORDER BY id").all(),
      ).toEqual([{ id: "reopened" }, { id: "retained" }]);
      expect(await client.loadConversationMessages("revoked")).toBeNull();
      expect(await client.loadConversationMessages("reopened")).toMatchObject({
        messages: [],
        userMessages: [message],
      });
    } finally {
      await client.close();
    }
  });

  test("cold SQLite fallback replays a transcript deletion before newer writes", async () => {
    const client = createSqliteWorkerClient({
      auth: createTestAuth("userA"),
      schemaVersion: 116,
      epochStore: createFakeEpochStore(),
      locks: createFakeLockAdapter(),
      channelTransport: createFakeChannelTransport(),
      spawnWorker: () => {
        throw new Error("OPFS is unavailable");
      },
      journal: createFakeJournal(),
      opfsSupported: () => false,
    });
    const message = { _id: "message", timestamp: Date.now() };
    try {
      client.writeConversationMessages("revoked", [message], {});
      client.writeConversationUserMessages("revoked", [message]);
      const deletion = client.deleteConversationMessages(["revoked"]);
      client.writeConversationMessages("retained", [message], {});
      client.writeConversationUserMessages("retained", [message]);
      await deletion;

      expect(client.isMemoryFallback()).toBe(true);
      expect(await client.loadConversationMessages("revoked")).toBeNull();
      expect(await client.loadConversationMessages("retained")).toMatchObject({
        messages: [message],
        userMessages: [message],
      });
      await client.deleteConversationMessages(["retained"]);
      expect(await client.loadConversationMessages("retained")).toBeNull();
    } finally {
      await client.close();
    }
  });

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
        const transcript = { _id: "replayed-message", timestamp: now };
        client.writeConversationMessages("revoked-in-flight", [transcript], {});
        client.writeConversationUserMessages("revoked-in-flight", [transcript]);
        const flushing = client.flushPersistence();
        await waitUntil(() => heldFlush !== null, 1000, "flush dispatched");

        const deleting = client.deleteConversationMessages([
          "revoked-in-flight",
        ]);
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
        await Promise.all([flushing, deleting]);
        client.setHydrating(false);
        expect(client.isMemoryFallback()).toBe(true);
        expect(
          await client.loadConversationMessages("revoked-in-flight"),
        ).toBeNull();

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

test("an unencodable batch fails in the worker, rotates the generation and does not poison it", async () => {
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
    expect(flushes).toHaveLength(1);
    expect(await client.loadCache(["sessions"])).toBeNull();
    const clean = { _id: "clean", updated_at: Date.now() };
    client.writePatches([patch("sessions", clean._id)], {
      sessions: { clean },
    });
    await client.flushPersistence();
    expect(await client.loadCache(["sessions"])).toEqual({
      sessions: { clean },
    });
    expect(flushes).toHaveLength(2);
  } finally {
    await client.close();
  }
});

test("a batch the worker channel cannot clone drops once and does not requeue", async () => {
  const dir = tempDir("sqlite-clone-error-");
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
          worker.postMessage(structuredClone(message));
        },
      };
    },
    journal: createFakeJournal(),
    directories: diskEpochDirectories(dir),
    opfsSupported: () => true,
  });
  try {
    await client.loadCache(["sessions"]);
    client.writePatches([patch("sessions", "bad")], {
      sessions: {
        bad: { _id: "bad", render: () => "x", updated_at: Date.now() },
      },
    });
    await client.flushPersistence();
    await waitUntil(
      () => client.holdsLock() && epochStore.read()?.generation === 2,
    );
    expect(flushes).toHaveLength(1);
    const clean = { _id: "clean", updated_at: Date.now() };
    client.writePatches([patch("sessions", clean._id)], {
      sessions: { clean },
    });
    await client.flushPersistence();
    expect(await client.loadCache(["sessions"])).toEqual({
      sessions: { clean },
    });
    expect(flushes).toHaveLength(2);
    expect(epochStore.read()?.generation).toBe(2);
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

test("a flush posts the batch without serializing it on the main thread", async () => {
  const dir = tempDir("sqlite-flush-no-stringify-");
  const channelTransport = createFakeChannelTransport();
  const { spawner } = createDiskWorkerSpawner(dir, channelTransport);
  const posted: unknown[] = [];
  const client = createSqliteWorkerClient({
    auth: createTestAuth("userA"),
    schemaVersion: 116,
    epochStore: createFakeEpochStore(),
    locks: createFakeLockAdapter(),
    channelTransport,
    spawnWorker(epoch, receive, crash) {
      const worker = spawner(epoch, receive, crash);
      return {
        terminate: () => worker.terminate(),
        postMessage(message) {
          const request = message as { op?: string; payload?: unknown };
          if (request.op === "flushBatch") posted.push(request.payload);
          worker.postMessage(message);
        },
      };
    },
    journal: createFakeJournal(),
    directories: diskEpochDirectories(dir),
    opfsSupported: () => true,
  });
  const stringify = spyOn(JSON, "stringify");
  try {
    await client.loadCache(["sessions"]);
    const row = { _id: "row", updated_at: Date.now() };
    client.writePatches([patch("sessions", row._id)], {
      sessions: { row },
    });
    await client.flushPersistence();
    expect(posted).toHaveLength(1);
    expect(stringify.mock.calls.some(([value]) => value === posted[0])).toBe(
      false,
    );
    expect(await client.loadCache(["sessions"])).toEqual({
      sessions: { row },
    });
  } finally {
    stringify.mockRestore();
    await client.close();
  }
});

test("the persisted shadow keeps ids and doc detail workspaces, never rows", () => {
  const knownIds = new Map<string, Set<string>>();
  const workspaces = new Map<string, string | undefined>();
  recordKnownState(knownIds, workspaces, {
    sessions: { s1: { _id: "s1", title: "big" } },
    docDetails: { d1: { _id: "d1", workspace: "team:a", content: "x" } },
  });
  expect(knownIds.get("sessions")).toEqual(new Set(["s1"]));
  expect([...workspaces]).toEqual([["d1", "team:a"]]);
  const built = buildFlushPayload({
    batch: {
      principal: "userA",
      accountKey: null,
      scope: 0,
      patches: [patch("sessions", "s2"), patch("docDetails", "d2")],
      state: {
        sessions: { s2: { _id: "s2" } },
        docDetails: { d2: { _id: "d2", workspace: "user:b" } },
      },
      evictions: new Map(),
      conversations: new Map(),
    },
    knownIds,
    writeSyncMeta: false,
    authEpoch: 0,
  });
  built!.commitShadow(knownIds, workspaces);
  expect(knownIds.get("sessions")).toEqual(new Set(["s1", "s2"]));
  expect(knownIds.get("docDetails")).toEqual(new Set(["d1", "d2"]));
  expect([...workspaces]).toEqual([
    ["d1", "team:a"],
    ["d2", "user:b"],
  ]);
});
