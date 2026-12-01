import type { OwnerRecord } from "../epoch-ownership";
import { prepareCopiedDatabase, UnreadableCopy } from "../opfs-copy";
import type { SqliteOwnerCommand } from "../protocol";
import { Database } from "bun:sqlite";
import type { AuthPrincipalChange, AuthTokenState } from "@platform/auth/web";
import type { Patch } from "mutative";
import { copyFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { JournalBridge } from "../journal-bridge";
import {
  epochDirectory,
  type CacheEpoch,
  type ChannelTransport,
  type EpochStore,
  type LockAdapter,
  type WorkerHandle,
  type WorkerSpawner,
} from "../protocol";
import type { SqliteDriver, SqlValue } from "../schema";
import { createSqliteWorkerHost } from "../worker-host";

export const patch = (...path: string[]): Patch => ({
  op: "replace",
  path,
  value: null,
});

export function createFakeChannelTransport(): ChannelTransport {
  const channels = new Map<
    string,
    Set<{ onMessage: (data: unknown) => void }>
  >();
  return {
    open(channelName, onMessage) {
      let listeners = channels.get(channelName);
      if (!listeners) channels.set(channelName, (listeners = new Set()));
      const entry = { onMessage };
      listeners.add(entry);
      return {
        post(data) {
          const copy = structuredClone(data);
          const current = [...(channels.get(channelName) ?? [])];
          queueMicrotask(() => {
            for (const target of current) {
              if (target !== entry) target.onMessage(copy);
            }
          });
        },
        close() {
          channels.get(channelName)?.delete(entry);
        },
      };
    },
  };
}

export function createFakeLockAdapter(): LockAdapter {
  const held = new Map<
    string,
    Array<{
      signal: AbortSignal;
      run: () => void;
    }>
  >();

  const drain = (name: string) => {
    const queue = held.get(name);
    if (!queue || queue.length === 0) return;
    while (queue.length > 0 && queue[0].signal.aborted) queue.shift();
    if (queue.length === 0) {
      held.delete(name);
      return;
    }
    queue[0].run();
  };

  return {
    request(name, signal, onAcquired) {
      if (signal.aborted) return Promise.resolve();
      return new Promise<void>((resolve) => {
        let queue = held.get(name);
        if (!queue) held.set(name, (queue = []));

        const entry = {
          signal,
          run: () => {
            if (signal.aborted) {
              queue!.shift();
              drain(name);
              resolve();
              return;
            }
            Promise.resolve()
              .then(() => onAcquired())
              .finally(() => {
                const idx = queue!.indexOf(entry);
                if (idx >= 0) queue!.splice(idx, 1);
                drain(name);
                resolve();
              });
          },
        };
        const wasIdle = queue.length === 0;
        queue.push(entry);
        const onAbort = () => {
          const idx = queue!.indexOf(entry);
          if (idx > 0) {
            queue!.splice(idx, 1);
            resolve();
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
        if (wasIdle) queueMicrotask(() => drain(name));
      });
    },
  };
}

export function createFakeEpochStore(
  initial: CacheEpoch | null = null,
): EpochStore {
  let current = initial;
  const listeners = new Set<(epoch: CacheEpoch | null) => void>();
  return {
    read: () => current,
    write(epoch) {
      current = epoch;
      queueMicrotask(() => {
        for (const listener of [...listeners]) listener(epoch);
      });
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export function createFakeJournal(): JournalBridge & {
  outbox: any[];
  pending: Record<string, any>;
} {
  let owner: OwnerRecord | null = null;
  const outbox: any[] = [];
  const pending: Record<string, any> = {};
  return {
    owner: {
      async read(signal) {
        signal.throwIfAborted();
        return owner;
      },
      async update(signal, decide) {
        signal.throwIfAborted();
        const mutation = decide(owner);
        if (!mutation) return owner;
        const keep = mutation.record.principal;
        if (mutation.removeOtherAccounts) {
          for (let i = outbox.length - 1; i >= 0; i--)
            if (outbox[i]?.accountId !== keep || keep === null)
              outbox.splice(i, 1);
          if (owner?.principal !== keep || keep === null)
            for (const key of Object.keys(pending)) delete pending[key];
        }
        owner = mutation.record;
        return owner;
      },
    },
    outbox,
    pending,
    enqueueDispatch: async (entry) => {
      outbox.push(entry);
    },
    removeDispatch: async (id) => {
      const idx = outbox.findIndex((item) => item.id === id);
      if (idx >= 0) outbox.splice(idx, 1);
    },
    loadOutbox: async () => [...outbox],
    outboxAccountId: () => "userA",
    persistPendingMessageChanges: () => {},
    loadJournalKeys: async (keys) => {
      const wanted = keys ? new Set(keys) : null;
      if (
        (!wanted || wanted.has("pending")) &&
        Object.keys(pending).length > 0
      ) {
        return { pending: { ...pending } };
      }
      return {};
    },
    writePendingEntries: async (patches, nextPending) => {
      if (patches.some(({ path }) => path[0] === "pending")) {
        for (const k of Object.keys(pending)) delete pending[k];
        Object.assign(pending, nextPending ?? {});
      }
    },
    purgeJournal: async () => {
      outbox.length = 0;
      for (const k of Object.keys(pending)) delete pending[k];
    },
  };
}

function wrapBunSqliteDriver(
  db: Database,
  onWriteError?: (error: unknown) => void,
  onRead?: (rows: number) => void,
): SqliteDriver {
  return {
    exec(sql: string) {
      try {
        return db.exec(sql);
      } catch (error) {
        onWriteError?.(error);
        throw error;
      }
    },
    prepare<Row>(sql: string) {
      const query = db.query<Row, SqlValue[]>(sql);
      return {
        get: (...params: SqlValue[]) => {
          const row = query.get(...params) ?? null;
          onRead?.(row === null ? 0 : 1);
          return row;
        },
        all: (...params: SqlValue[]) => {
          const rows = query.all(...params);
          onRead?.(rows.length);
          return rows;
        },
        run: (...params: SqlValue[]) => {
          try {
            return query.run(...params);
          } catch (error) {
            onWriteError?.(error);
            throw error;
          }
        },
        finalize() {
          try {
            query.finalize();
          } catch {}
        },
      };
    },
    transaction<Result>(body: () => Result): () => Result {
      const tx = db.transaction(body);
      return () => {
        try {
          return tx();
        } catch (error) {
          onWriteError?.(error);
          throw error;
        }
      };
    },
  };
}

export function createDiskWorkerSpawner(
  rootDir: string,
  channelTransport: ChannelTransport,
  opts?: {
    onSpawn?: (epoch: CacheEpoch) => void;
    beforeOpen?: (db: Database, epoch: CacheEpoch) => void;
    hang?: () => boolean;
    hangRpc?: () => boolean;
    failOpfs?: () => boolean;
    failOpenError?: () => unknown;
    onRead?: (rows: number) => void;
  },
): { spawner: WorkerSpawner; openDbs: Database[] } {
  let seq = 0;
  const openDbs: Database[] = [];
  const spawner: WorkerSpawner = (epoch, onMessage) => {
    opts?.onSpawn?.(epoch);
    const workerId = `w-${++seq}`;
    let host: ReturnType<typeof createSqliteWorkerHost> | null = null;
    let workerDb: Database | null = null;
    let terminated = false;
    const workerEndpoints = new Set<ReturnType<ChannelTransport["open"]>>();
    const workerTransport: ChannelTransport = {
      open(channelName, handler) {
        const endpoint = channelTransport.open(channelName, (data) => {
          if (!terminated) handler(data);
        });
        const wrapped = {
          post(data: unknown) {
            if (!terminated) endpoint.post(data);
          },
          close() {
            workerEndpoints.delete(wrapped);
            endpoint.close();
          },
        };
        workerEndpoints.add(wrapped);
        return wrapped;
      },
    };

    const handle: WorkerHandle = {
      postMessage(msg: unknown) {
        if (terminated) return;
        const cmd = msg as SqliteOwnerCommand;
        if (cmd.type === "close") {
          if (host) void host.close();
          return;
        }
        if (cmd.type === "init") {
          if (opts?.hang?.()) return;
          const dbDir = join(rootDir, epochDirectory(epoch).slice(1));
          const file = join(dbDir, "cache.sqlite3");
          host = createSqliteWorkerHost({
            workerId,
            epoch,
            unpublished: cmd.unpublished,
            channelTransport: workerTransport,
            openDatabase: async (_ep, onWriteError) => {
              if (opts?.failOpenError) {
                const injected = opts.failOpenError();
                if (injected) throw injected;
              }
              if (opts?.failOpfs?.()) {
                throw new Error("Missing required OPFS APIs.");
              }
              mkdirSync(dbDir, { recursive: true });
              if (cmd.copyFrom) {
                const source = join(
                  rootDir,
                  epochDirectory(cmd.copyFrom).slice(1),
                  "cache.sqlite3",
                );
                try {
                  copyFileSync(source, file);
                } catch (error) {
                  throw new UnreadableCopy("SQLite source file missing", {
                    cause: error,
                  });
                }
              }
              const db = new Database(file);
              workerDb = db;
              openDbs.push(db);
              opts?.beforeOpen?.(db, epoch);
              const driver = wrapBunSqliteDriver(
                db,
                onWriteError,
                opts?.onRead,
              );
              if (cmd.copyFrom || cmd.reset)
                prepareCopiedDatabase(driver, cmd.copyFrom, epoch, cmd.reset);
              return {
                driver,
                close: () => {
                  try {
                    db.close();
                  } catch {}
                },
              };
            },
            postToOwner: (reply) => {
              if (!terminated) queueMicrotask(() => onMessage(reply));
            },
          });
          void host.start();
          return;
        }
        if (opts?.hangRpc?.()) return;
        if (host) void host.handleOwnerMessage(msg);
      },
      terminate() {
        terminated = true;
        for (const ep of [...workerEndpoints]) ep.close();
        workerEndpoints.clear();
        if (workerDb) {
          try {
            workerDb.close();
          } catch {}
          workerDb = null;
        }
      },
    };
    return handle;
  };
  return { spawner, openDbs };
}

export function createTestAuth(initialPrincipal: string | null = "userA") {
  let principal: string | null = initialPrincipal;
  let tokenState: AuthTokenState = initialPrincipal ? "named" : "absent";
  let authEpoch = 0;
  const listeners = new Set<(change: AuthPrincipalChange) => void>();
  return {
    current: () => principal,
    resolve: async () => principal,
    tokenState: () => tokenState,
    epoch: () => authEpoch,
    subscribe(listener: (change: AuthPrincipalChange) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setPrincipal(next: string | null, nextState?: AuthTokenState) {
      const previous = principal;
      principal = next;
      tokenState = nextState ?? (next ? "named" : "absent");
      if (previous !== next) {
        const change = {
          previous,
          next,
          source: "sibling",
          epoch: ++authEpoch,
        } as const;
        for (const listener of listeners) listener(change);
      }
    },
  };
}

export async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 1500,
  label = "condition",
) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

export function diskEpochDirectories(rootDir: string) {
  return {
    async list() {
      return readdirSync(rootDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    },
    async remove(epoch: CacheEpoch) {
      rmSync(join(rootDir, epochDirectory(epoch).slice(1)), {
        recursive: true,
        force: true,
      });
    },
  };
}
