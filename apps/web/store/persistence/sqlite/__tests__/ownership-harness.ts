import { Database } from "bun:sqlite";
import type {
  CacheAuth,
  CacheToken,
  OwnerMutation,
  OwnerRecord,
} from "../epoch-ownership";
import { prepareCopiedDatabase } from "../opfs-copy";
import {
  epochId,
  epochLockName,
  type CacheEpoch,
  type ChannelTransport,
  type LockAdapter,
  type SqliteOwnerCommand,
  type WorkerSpawner,
} from "../protocol";
import type { SqliteDriver } from "../schema";
import {
  createWorkerConnection,
  type WorkerConnection,
  type WorkerConnectionDeps,
} from "../worker-connection";
import { createSqliteWorkerHost, type SqliteWorkerHost } from "../worker-host";

export const epoch = (
  generation = 1,
  accountEpoch = 1,
  principal: string | null = "A",
): CacheEpoch => ({
  schemaVersion: 116,
  accountEpoch,
  generation,
  principal,
  copyLineage: 1,
  updatedAt: 0,
});

export function driverFor(db: Database): SqliteDriver {
  return {
    exec: (sql) => db.exec(sql),
    prepare<Row>(sql: string) {
      return db.prepare<Row, (string | number | null)[]>(sql);
    },
    transaction<Result>(body: () => Result) {
      return db.transaction(body).immediate;
    },
  };
}

export async function until(condition: () => boolean) {
  for (let retry = 0; retry < 250; retry++) {
    if (condition()) return;
    await Bun.sleep(2);
  }
  throw new Error("Condition did not settle");
}

export function ownershipHarness() {
  let stored: CacheEpoch | null = null;
  let owner: OwnerRecord | null = null;
  let token: CacheToken = { principal: "A", state: "named" };
  let tokenEpoch = 0;
  const tokenListeners = new Set<
    Parameters<NonNullable<CacheAuth["subscribe"]>>[0]
  >();
  const storageListeners = new Map<string, (next: CacheEpoch | null) => void>();
  const rooms = new Map<string, Set<(data: unknown) => void>>();
  const held = new Set<string>();
  const queues = new Map<string, Promise<void>>();
  const files = new Map<string, Database>();
  const clients: WorkerConnection[] = [];
  const workerEvents = new Map<
    string,
    { receive: (data: unknown) => void; crash: (message: string) => void }
  >();
  const eventLog: string[] = [];
  const channelMessages: unknown[] = [];
  const copies: string[] = [];
  const mutations: OwnerMutation[] = [];
  const hooks = {
    readOwner: undefined as
      | ((signal: AbortSignal) => Promise<void>)
      | undefined,
    beforeDecision: undefined as
      | ((signal: AbortSignal) => Promise<void>)
      | undefined,
    decisionFailed: undefined as ((error: unknown) => void) | undefined,
    beforeList: undefined as (() => Promise<void>) | undefined,
    beforeCopy: undefined as (() => Promise<void>) | undefined,
    failWrite: false,
    failRead: false,
    snapshot: undefined as (() => string | null) | undefined,
    resolve: undefined as (() => Promise<string | null>) | undefined,
  };

  const channelTransport: ChannelTransport = {
    open(name, receive) {
      const room = rooms.get(name) ?? new Set();
      rooms.set(name, room);
      room.add(receive);
      return {
        post(data) {
          channelMessages.push(data);
          for (const peer of room)
            if (peer !== receive)
              queueMicrotask(() => {
                if (room.has(peer)) peer(structuredClone(data));
              });
        },
        close() {
          room.delete(receive);
        },
      };
    },
  };

  const locks: LockAdapter = {
    async request(name, signal, grant) {
      const previous = queues.get(name);
      const done = Promise.withResolvers<void>();
      queues.set(name, done.promise);
      if (previous) await previous;
      try {
        signal.throwIfAborted();
        held.add(name);
        eventLog.push(`lock ${name}`);
        await grant();
      } finally {
        held.delete(name);
        done.resolve();
        if (queues.get(name) === done.promise) queues.delete(name);
      }
    },
  };

  const spawnWorker: WorkerSpawner = (target, receive, crash) => {
    let host: SqliteWorkerHost | undefined;
    let alive = true;
    let task = Promise.resolve();
    const id = epochId(target);
    workerEvents.set(id, { receive, crash });
    return {
      postMessage(raw) {
        const command = raw as SqliteOwnerCommand;
        task = task
          .then(async () => {
            if (!alive) return;
            if (command.type === "close") return host?.close();
            if (command.type !== "init")
              return host?.handleOwnerMessage(command);
            host = createSqliteWorkerHost({
              workerId: `worker:${id}`,
              epoch: target,
              channelTransport,
              unpublished: command.unpublished,
              async openDatabase() {
                let db = files.get(id);
                if (command.copyFrom) {
                  const source = command.copyFrom;
                  if (!held.has(epochLockName(source)))
                    throw new Error("Source lock missing");
                  eventLog.push(`copy ${id}`);
                  copies.push(id);
                  await hooks.beforeCopy?.();
                  if (!alive) throw new Error("Copy canceled");
                  const from = files.get(epochId(source));
                  if (!from) throw new Error("Source file missing");
                  db = new Database(from.serialize());
                  files.set(id, db);
                  prepareCopiedDatabase(
                    driverFor(db),
                    source,
                    target,
                    command.reset,
                  );
                }
                if (!db) {
                  db = new Database(":memory:");
                  files.set(id, db);
                }
                if (!command.copyFrom && command.reset)
                  prepareCopiedDatabase(
                    driverFor(db),
                    undefined,
                    target,
                    command.reset,
                  );
                return { driver: driverFor(db), close() {} };
              },
              postToOwner(data) {
                if (alive) receive(data);
              },
            });
            await host.start();
          })
          .catch((error: unknown) => {
            if (alive) crash(String(error));
          });
      },
      terminate() {
        if (!alive) return;
        alive = false;
        eventLog.push(`terminate ${id}`);
        void host?.close();
      },
    };
  };

  const auth: CacheAuth = {
    read: () => token,
    resolve: async () => (hooks.resolve ? hooks.resolve() : token.principal),
    snapshot: () => (hooks.snapshot ? hooks.snapshot() : token.principal),
    check() {},
    epoch: () => tokenEpoch,
    subscribe(listener) {
      tokenListeners.add(listener);
      return () => {
        tokenListeners.delete(listener);
      };
    },
  };

  function join(name: string, overrides: Partial<WorkerConnectionDeps> = {}) {
    const client = createWorkerConnection({
      clientId: name,
      auth,
      schemaVersion: 116,
      now: Date.now,
      locks,
      channelTransport,
      spawnWorker,
      directories: {
        async list() {
          await hooks.beforeList?.();
          return [...files.keys()].map((key) => `codecast-sqlite-${key}`);
        },
        async remove(target) {
          eventLog.push(`remove ${epochId(target)}`);
          files.get(epochId(target))?.close();
          files.delete(epochId(target));
        },
      },
      journal: {
        async read(signal) {
          await hooks.readOwner?.(signal);
          signal.throwIfAborted();
          return owner;
        },
        async update(signal, decide) {
          await hooks.beforeDecision?.(signal);
          signal.throwIfAborted();
          let mutation: OwnerMutation | null;
          try {
            mutation = decide(owner);
          } catch (error) {
            hooks.decisionFailed?.(error);
            throw error;
          }
          if (mutation) {
            mutations.push(mutation);
            owner = mutation.record;
          }
          return owner;
        },
      },
      epochStore: {
        read: () => {
          if (hooks.failRead) throw new Error("Storage unavailable");
          return stored;
        },
        write(next) {
          if (hooks.failWrite) return false;
          stored = next;
          eventLog.push(`publish ${epochId(next)}`);
          for (const [client, listener] of storageListeners)
            if (client !== name) queueMicrotask(() => listener(next));
        },
        subscribe(listener) {
          storageListeners.set(name, listener);
          return () => {
            storageListeners.delete(name);
          };
        },
      },
      ...overrides,
    });
    clients.push(client);
    return client;
  }

  return {
    join,
    copies,
    held,
    hooks,
    eventLog,
    channelMessages,
    workerEvents,
    mutations,
    files,
    locks,
    owned: () => owner,
    published: () => stored,
    seed(nextOwner: OwnerRecord | null, nextEpoch: CacheEpoch | null) {
      owner = nextOwner;
      stored = nextEpoch;
    },
    orphan(target: CacheEpoch) {
      files.set(epochId(target), new Database(":memory:"));
    },
    epochChanged(next: CacheEpoch) {
      stored = next;
      for (const listener of storageListeners.values()) listener(next);
    },
    clearStorage() {
      stored = null;
      for (const listener of storageListeners.values()) listener(null);
    },
    setToken(
      next: CacheToken,
      type?: "tokenChanged" | "tokenHeld" | "tokenReleased",
      source: "own" | "sibling" = "sibling",
    ) {
      const previous = token.principal;
      if (next.principal !== previous) tokenEpoch++;
      token = next;
      if (type)
        for (const listener of tokenListeners)
          listener(type, source, { previous, next: next.principal });
    },
    close() {
      for (const client of clients) client.close();
    },
  };
}
