import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { createWorkerConnection } from "./worker-connection";
import { createSqliteWorkerHost } from "./worker-host";
import {
  epochChannelName,
  epochId,
  epochLockName,
  type CacheEpoch,
  type ChannelEndpoint,
  type ChannelTransport,
  type EpochStore,
  type LockAdapter,
  type WorkerHandle,
} from "./protocol";
import type { SqliteDriver, SqlValue } from "./schema";

function makeBunDriver(): { driver: SqliteDriver; close(): void } {
  const db = new Database(":memory:");
  return {
    driver: {
      exec: (sql) => db.exec(sql),
      prepare: <Row extends Record<string, unknown>>(sql: string) => {
        const stmt = db.prepare(sql);
        return {
          get: (...params: SqlValue[]) =>
            (stmt.get(...(params as never[])) as Row | null) ?? null,
          all: (...params: SqlValue[]) =>
            stmt.all(...(params as never[])) as Row[],
          run: (...params: SqlValue[]) => stmt.run(...(params as never[])),
          finalize: () => stmt.finalize(),
        };
      },
      transaction: <Result>(body: () => Result) => {
        const tx = db.transaction(body);
        return () => tx();
      },
    },
    close: () => db.close(),
  };
}

function makeFakeChannels(): ChannelTransport {
  const rooms = new Map<string, Set<(data: unknown) => void>>();
  return {
    open(name, onMessage): ChannelEndpoint {
      let set = rooms.get(name);
      if (!set) rooms.set(name, (set = new Set()));
      set.add(onMessage);
      return {
        post(data) {
          for (const listener of rooms.get(name) ?? []) {
            if (listener !== onMessage) listener(data);
          }
        },
        close() {
          rooms.get(name)?.delete(onMessage);
        },
      };
    },
  };
}

function makeFakeLocks(): LockAdapter {
  const held = new Set<string>();
  return {
    async request(name, _signal, callback) {
      if (held.has(name)) return new Promise<void>(() => {});
      held.add(name);
      try {
        await callback();
      } finally {
        held.delete(name);
      }
    },
  };
}

function makeInMemoryEpochStore(initial: CacheEpoch | null = null): {
  store: EpochStore;
  clear(): void;
} {
  let current = initial;
  const listeners = new Set<(next: CacheEpoch | null) => void>();
  return {
    clear() {
      current = null;
    },
    store: {
      read: () => current,
      write(epoch) {
        current = epoch;
        for (const fn of listeners) fn(epoch);
        return true;
      },
      subscribe(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    },
  };
}

describe("worker connection and host", () => {
  it("persists the next generation even when epochStore.read() is null", () => {
    const channels = makeFakeChannels();
    const locks = makeFakeLocks();
    const epochs = makeInMemoryEpochStore();
    let seq = 0;
    const conn = createWorkerConnection({
      clientId: "c1",
      auth: { current: () => "u1", tokenState: () => "named" },
      schemaVersion: 1,
      epochStore: epochs.store,
      locks,
      channelTransport: channels,
      spawnWorker: (): WorkerHandle => ({
        postMessage: () => {},
        terminate: () => {},
      }),
      workerTimeoutMs: 500,
      now: () => 1000 + seq++,
      createId: () => `req-${++seq}`,
      onOpfsMissing: () => {},
    });

    const first = conn.ensureActiveEpoch("u1", true);
    expect(first).not.toBeNull();
    expect(first!.generation).toBe(1);

    epochs.clear();
    expect(epochs.store.read()).toBeNull();

    conn.handleEpochFailure(first!, "flush-closed");
    const persisted = epochs.store.read();
    expect(persisted).not.toBeNull();
    expect(persisted!.generation).toBe(2);
    expect(persisted!.principal).toBe("u1");
    conn.close();
  });

  it("serves ping over the worker host and drains cleanly on close", async () => {
    const channels = makeFakeChannels();
    const epoch: CacheEpoch = {
      schemaVersion: 1,
      accountEpoch: 1,
      generation: 1,
      principal: "u1",
      updatedAt: 1,
    };
    const posted: unknown[] = [];
    const host = createSqliteWorkerHost({
      workerId: "w-1",
      epoch,
      channelTransport: channels,
      openDatabase: async () => makeBunDriver(),
      postToOwner: (msg) => posted.push(msg),
    });

    const started = await host.start();
    expect(started).toBe(true);
    expect(
      posted.some((m) => (m as { type?: string }).type === "worker-ready"),
    ).toBe(true);

    await host.handleOwnerMessage({
      type: "request",
      id: "r1",
      replyTo: "owner",
      epochId: epochId(epoch),
      principal: "u1",
      op: "ping",
      payload: {},
    });
    expect(
      posted.some(
        (m) =>
          (m as { type?: string; id?: string; ok?: boolean }).type ===
            "response" &&
          (m as { id?: string }).id === "r1" &&
          (m as { ok?: boolean }).ok === true,
      ),
    ).toBe(true);

    await host.close();
    expect(
      posted.some((m) => (m as { type?: string }).type === "worker-closing"),
    ).toBe(true);
  });

  it("does not spawn a zombie worker when lock grant rotates the epoch synchronously", async () => {
    const channels = makeFakeChannels();
    let grantFirstLock: (() => void) | null = null;
    const locks: LockAdapter = {
      request(_name, signal, callback) {
        if (!grantFirstLock) {
          return new Promise<void>((resolve) => {
            grantFirstLock = () => {
              if (signal.aborted) {
                resolve();
                return;
              }
              void Promise.resolve(callback()).finally(resolve);
            };
          });
        }
        return new Promise<void>(() => {});
      },
    };
    const epochs = makeInMemoryEpochStore();
    const spawnedEpochs: number[] = [];
    let seq = 0;
    const conn = createWorkerConnection({
      clientId: "c1",
      auth: { current: () => "u1", tokenState: () => "named" },
      schemaVersion: 1,
      epochStore: epochs.store,
      locks,
      channelTransport: channels,
      spawnWorker: (epoch): WorkerHandle => {
        spawnedEpochs.push(epoch.generation);
        return { postMessage: () => {}, terminate: () => {} };
      },
      workerTimeoutMs: 500,
      now: () => 1000 + seq++,
      createId: () => `req-${++seq}`,
      onOpfsMissing: () => {},
    });

    const g1 = conn.ensureActiveEpoch("u1", true)!;
    expect(epochLockName(g1).length).toBeGreaterThan(0);
    const peerBase = channels.open(epochChannelName(g1), () => {});
    peerBase.post({
      type: "worker-ready",
      workerId: "peer-1",
      epochId: epochId(g1),
      epoch: g1,
    });
    const writePromise = conn
      .send(g1, "u1", "writePatches", { patches: [], state: {} })
      .catch(() => {});

    grantFirstLock!();
    await writePromise;

    expect(conn.activeEpoch()?.generation).toBe(2);
    expect(spawnedEpochs).toEqual([]);
    peerBase.close();
    conn.close();
  });

  it("rejects queued requests on a failed worker host even after close begins", async () => {
    const channels = makeFakeChannels();
    const epoch: CacheEpoch = {
      schemaVersion: 1,
      accountEpoch: 1,
      generation: 1,
      principal: "u1",
      updatedAt: 1,
    };
    const posted: Array<Record<string, unknown>> = [];
    const { driver, close } = makeBunDriver();
    let failNextWrite = false;
    const failingDriver: SqliteDriver = {
      ...driver,
      transaction<Result>(body: () => Result) {
        const inner = driver.transaction(body);
        return () => {
          if (failNextWrite) {
            failNextWrite = false;
            throw new Error("disk full");
          }
          return inner();
        };
      },
    };
    const host = createSqliteWorkerHost({
      workerId: "w-fail",
      epoch,
      channelTransport: channels,
      openDatabase: async () => ({ driver: failingDriver, close }),
      postToOwner: (msg) => posted.push(msg as Record<string, unknown>),
    });

    expect(await host.start()).toBe(true);
    failNextWrite = true;
    const req1 = host.handleOwnerMessage({
      type: "request",
      id: "r1",
      replyTo: "owner",
      epochId: epochId(epoch),
      principal: "u1",
      op: "writePatches",
      payload: {
        patches: [
          { op: "replace", path: ["sessions", "s1"], value: { _id: "s1" } },
        ],
        state: { sessions: { s1: { _id: "s1" } }, pending: {} },
      },
    });
    const req2 = host.handleOwnerMessage({
      type: "request",
      id: "r2",
      replyTo: "owner",
      epochId: epochId(epoch),
      principal: "u1",
      op: "writePatches",
      payload: {
        patches: [{ op: "replace", path: ["syncMeta"], value: { cursor: 2 } }],
        state: { syncMeta: { cursor: 2 }, pending: {} },
      },
    });
    const closing = host.close();
    await Promise.all([req1, req2, closing]);

    const r2Reply = posted.find((m) => m.type === "response" && m.id === "r2");
    expect(r2Reply?.ok).toBe(false);
    expect(r2Reply?.code).toBe("write-failed");
  });

  it("persists incremented accountEpoch on purge after rotation-limit disable and returns to idle", () => {
    const channels = makeFakeChannels();
    const locks = makeFakeLocks();
    const epochs = makeInMemoryEpochStore();
    let seq = 0;
    const conn = createWorkerConnection({
      clientId: "c1",
      auth: { current: () => "u1", tokenState: () => "named" },
      schemaVersion: 1,
      epochStore: epochs.store,
      locks,
      channelTransport: channels,
      spawnWorker: (): WorkerHandle => ({
        postMessage: () => {},
        terminate: () => {},
      }),
      workerTimeoutMs: 500,
      now: () => 1000 + seq++,
      createId: () => `req-${++seq}`,
      onOpfsMissing: () => {},
    });

    for (let i = 0; i < 4; i++) {
      const ep = conn.ensureActiveEpoch("u1", true);
      if (ep) conn.handleEpochFailure(ep, "write-failed");
    }
    expect(conn.activeEpoch()).toBeNull();

    conn.rotateForPurge("u2");
    expect(epochs.store.read()?.accountEpoch).toBe(2);
    expect(epochs.store.read()?.principal).toBe("u2");
    conn.close();
  });

  it("closes opened channels and emits worker-closing when close runs during opening", async () => {
    const baseChannels = makeFakeChannels();
    let openCount = 0;
    let closeCount = 0;
    const trackingChannels = {
      open(name: string, onMessage: (data: unknown) => void) {
        openCount += 1;
        const inner = baseChannels.open(name, onMessage);
        let closed = false;
        return {
          post(data: unknown) {
            inner.post(data);
          },
          close() {
            if (closed) return;
            closed = true;
            closeCount += 1;
            inner.close();
          },
        };
      },
    };
    const epoch: CacheEpoch = {
      schemaVersion: 1,
      accountEpoch: 1,
      generation: 1,
      principal: "u1",
    };
    const posted: Array<Record<string, unknown>> = [];
    let resolveDb!: () => void;
    let dbClosed = false;
    const host = createSqliteWorkerHost({
      workerId: "w-open-close",
      epoch,
      channelTransport: trackingChannels,
      openDatabase: async () => {
        await new Promise<void>((resolve) => {
          resolveDb = resolve;
        });
        const { driver, close } = makeBunDriver();
        return {
          driver,
          close: () => {
            dbClosed = true;
            close();
          },
        };
      },
      postToOwner: (msg) => posted.push(msg as Record<string, unknown>),
    });

    const starting = host.start();
    expect(openCount).toBe(2);
    await host.close();
    expect(closeCount).toBe(2);
    expect(posted.some((m) => m.type === "worker-closing")).toBe(true);

    resolveDb();
    expect(await starting).toBe(false);
    expect(dbClosed).toBe(true);
  });

  it("calls onOpfsMissing before onEpochChange(null) when epochStore.write fails during rotation", () => {
    const channels = makeFakeChannels();
    const locks = makeFakeLocks();
    const epochs = makeInMemoryEpochStore();
    let failWrites = false;
    const events: string[] = [];
    let seq = 0;
    const conn = createWorkerConnection({
      clientId: "c-rot-fail",
      auth: { current: () => "u1", tokenState: () => "named" },
      schemaVersion: 1,
      epochStore: {
        read: () => epochs.store.read(),
        write: (epoch) => (failWrites ? false : epochs.store.write(epoch)),
      },
      locks,
      channelTransport: channels,
      spawnWorker: (): WorkerHandle => ({
        postMessage: () => {},
        terminate: () => {},
      }),
      workerTimeoutMs: 500,
      now: () => 1000 + seq++,
      createId: () => `req-${++seq}`,
      onOpfsMissing: () => events.push("opfs-missing"),
      onEpochChange: (epoch) => {
        if (epoch === null) events.push("epoch-null");
      },
    });

    const ep = conn.ensureActiveEpoch("u1", true);
    expect(ep).not.toBeNull();
    events.length = 0;
    failWrites = true;
    conn.handleEpochFailure(ep!, "write-failed");

    expect(events).toEqual(["opfs-missing", "epoch-null"]);
    conn.close();
  });
});
