import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { authPrincipal } from "../../../../lib/authPrincipal";
import {
  AUTH_JWT_STORAGE_KEY,
  issueFakeToken,
} from "../../../__tests__/fixtures/fakeAuthToken";
import { _reopenForTests, db } from "../../db";
import { replaceGlobals } from "../../../../test-helpers/globals";
import {
  epochDirectory,
  epochId,
  parseCacheEpoch,
  SQLITE_EPOCH_STORAGE_KEY,
  type CacheEpoch,
} from "../protocol";
import {
  createSqliteWorkerClient,
  type SqliteWorkerCacheClient,
} from "../worker-client";
import { createIdbJournalBridge } from "../journal-bridge";
import { installBrowserSqliteWorker } from "./browser-worker-globals";
import { removeTempDirs, tempDir } from "./client-harness";

export type StorageFault = "none" | "throw-all" | "quota-on-write";

type TraceWindow = EventTarget & {
  name: string;
  client: SqliteWorkerCacheClient | null;
  booted: boolean;
  closed: boolean;
  __CODECAST_ELECTRON__?: { isWarmSpare?: boolean };
};

export type Observation = {
  idbOwner: string;
  idbCurrentUser: string;
  idbOutbox: number;
  idbPending: number;
  epoch: string;
  sqliteOwner: string;
  sqliteCurrentUser: string;
  sqliteThreadUnread: string;
};

export type Triple = {
  window: string;
  from: string;
  event: string;
  to: string;
  writes: string[];
};

function sharedOriginStorage(origin: TraceOrigin): Storage {
  const map = new Map<string, string>();
  const announce = (
    key: string | null,
    oldValue: string | null,
    newValue: string | null,
  ) => {
    for (const target of origin.windows) {
      if (target === origin.active) continue;
      const event = Object.assign(new Event("storage"), {
        key,
        oldValue,
        newValue,
        storageArea: storage,
      });
      queueMicrotask(() => {
        const previous = origin.active;
        origin.active = target;
        try {
          target.dispatchEvent(event);
        } finally {
          origin.active = previous;
        }
      });
    }
  };
  const guard = (write: boolean) => {
    if (origin.storageFault === "throw-all")
      throw new DOMException("The operation is insecure.", "SecurityError");
    if (write && origin.storageFault === "quota-on-write")
      throw new DOMException("Quota exceeded", "QuotaExceededError");
  };
  const storage: Storage = {
    get length() {
      guard(false);
      return map.size;
    },
    key(index) {
      guard(false);
      return [...map.keys()][index] ?? null;
    },
    getItem(key) {
      guard(false);
      return map.get(key) ?? null;
    },
    setItem(key, value) {
      guard(true);
      const old = map.get(key) ?? null;
      map.set(key, String(value));
      if (key === SQLITE_EPOCH_STORAGE_KEY)
        origin.timeline.push(
          `ls:epoch=${describeEpoch(parseCacheEpoch(String(value)))}`,
        );
      announce(key, old, String(value));
    },
    removeItem(key) {
      guard(true);
      const old = map.get(key) ?? null;
      map.delete(key);
      announce(key, old, null);
    },
    clear() {
      guard(true);
      map.clear();
      announce(null, null, null);
    },
  };
  origin.hideEpoch = <T>(read: () => T): T => {
    const stored = map.get(SQLITE_EPOCH_STORAGE_KEY);
    map.delete(SQLITE_EPOCH_STORAGE_KEY);
    try {
      return read();
    } finally {
      if (stored !== undefined) map.set(SQLITE_EPOCH_STORAGE_KEY, stored);
    }
  };
  return storage;
}

export type TraceOrigin = {
  windows: TraceWindow[];
  active: TraceWindow | null;
  storageFault: StorageFault;
  storage: Storage;
  hideEpoch<T>(read: () => T): T;
  idb: IDBFactory;
  root: string;
  worker: ReturnType<typeof installBrowserSqliteWorker>;
  triples: Triple[];
  timeline: string[];
  draining(window: TraceWindow): number;
  holdWorkerMessages(hold: boolean): void;
  restore(): Promise<void>;
};

let windowSequence = 0;

export async function openOrigin(
  opts: { opfs?: boolean } = {},
): Promise<TraceOrigin> {
  const root = tempDir("sqlite-cache-trace-");
  const worker = installBrowserSqliteWorker(root);
  const drains = new Map<object, TraceWindow | null>();
  const origin = {
    windows: [],
    active: null,
    storageFault: "none",
    idb: new IDBFactory(),
    root,
    worker,
    triples: [],
    timeline: [],
    draining: (target: TraceWindow) =>
      [...drains.values()].filter((owner) => owner === target).length,
  } as unknown as TraceOrigin;
  origin.storage = sharedOriginStorage(origin);
  const navigatorObject = globalThis.navigator as unknown as Record<
    string,
    unknown
  >;
  const storageDescriptor = Object.getOwnPropertyDescriptor(
    navigatorObject,
    "storage",
  );
  if (opts.opfs === false)
    Object.defineProperty(navigatorObject, "storage", {
      configurable: true,
      value: {},
    });
  const restoreGlobals = replaceGlobals({
    localStorage: origin.storage,
    window: new EventTarget(),
    indexedDB: origin.idb,
    IDBKeyRange,
  });
  origin.storage.setItem(AUTH_JWT_STORAGE_KEY, issueFakeToken("userA"));
  await _reopenForTests({ indexedDB: origin.idb, IDBKeyRange });
  const unhook = hookTimeline(origin, drains);
  authPrincipal.check();
  origin.restore = async () => {
    for (const target of origin.windows) target.client?.close();
    origin.holdWorkerMessages(false);
    await settle();
    unhook();
    if (storageDescriptor)
      Object.defineProperty(navigatorObject, "storage", storageDescriptor);
    worker.restore();
    for (const open of worker.databases) {
      try {
        open.close();
      } catch {}
    }
    restoreGlobals();
    removeTempDirs();
  };
  return origin;
}

export async function openWindow(
  origin: TraceOrigin,
  opts: { warmSpare?: boolean } = {},
): Promise<TraceWindow> {
  const target = Object.assign(new EventTarget(), {
    name: `w${origin.windows.length + 1}`,
    client: null,
    booted: false,
    closed: false,
  }) as TraceWindow;
  if (opts.warmSpare) target.__CODECAST_ELECTRON__ = { isWarmSpare: true };
  origin.windows.push(target);
  return target;
}

export async function startClient(
  origin: TraceOrigin,
  target: TraceWindow,
): Promise<SqliteWorkerCacheClient> {
  const specifier = `../storage?trace-window=${++windowSequence}`;
  const mod = (await import(specifier)) as typeof import("../storage");
  return inWindow(origin, target, () => {
    target.client = mod.getSqliteCacheStorage() as SqliteWorkerCacheClient;
    return target.client;
  });
}

export function inWindow<T>(
  origin: TraceOrigin,
  target: TraceWindow,
  run: () => T,
): T {
  const previous = origin.active;
  origin.active = target;
  (globalThis as { window?: unknown }).window = target;
  try {
    return run();
  } finally {
    origin.active = previous;
  }
}

export async function settle(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setTimeout(r, 5));
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 2000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, 5));
  }
  return false;
}

export async function raceTimeout<T>(
  promise: Promise<T>,
  ms: number,
): Promise<T | "timeout"> {
  return Promise.race([
    promise,
    new Promise<"timeout">((resolve) =>
      setTimeout(() => resolve("timeout"), ms),
    ),
  ]);
}

export function signIn(origin: TraceOrigin, principal: string | null): void {
  const previous = origin.active;
  origin.active = null;
  try {
    if (principal === null) origin.storage.removeItem(AUTH_JWT_STORAGE_KEY);
    else
      origin.storage.setItem(AUTH_JWT_STORAGE_KEY, issueFakeToken(principal));
  } finally {
    origin.active = previous;
  }
  authPrincipal.check();
}

function readEpochRaw(origin: TraceOrigin): CacheEpoch | null {
  const fault = origin.storageFault;
  origin.storageFault = "none";
  try {
    return parseCacheEpoch(origin.storage.getItem(SQLITE_EPOCH_STORAGE_KEY));
  } finally {
    origin.storageFault = fault;
  }
}

function describeEpoch(epoch: CacheEpoch | null): string {
  if (!epoch) return "-";
  return `${epochId(epoch)}:${epoch.principal ?? "null"}`;
}

function principalOf(value: unknown): string {
  if (value === undefined) return "-";
  const principal = (value as { principal?: unknown; _id?: unknown } | null)
    ?.principal;
  if (principal !== undefined) return String(principal);
  const id = (value as { _id?: unknown } | null)?._id;
  return id === undefined ? JSON.stringify(value) : String(id);
}

function readSqliteMeta(
  origin: TraceOrigin,
  epoch: CacheEpoch | null,
): Record<string, unknown> | null {
  if (!epoch) return null;
  const file = join(
    origin.root,
    epochDirectory(epoch).slice(1),
    "cache.sqlite3",
  );
  if (!existsSync(file)) return null;
  const reader = new Database(file, { readonly: true });
  try {
    const rows = reader
      .query<{ key: string; value: string }, []>("SELECT key, value FROM meta")
      .all();
    return Object.fromEntries(
      rows.map((row) => [row.key, JSON.parse(row.value)]),
    );
  } catch {
    return null;
  } finally {
    reader.close();
  }
}

export async function observe(origin: TraceOrigin): Promise<Observation> {
  let idbOwner = "unreadable";
  let idbCurrentUser = "unreadable";
  let idbOutbox = -1;
  let idbPending = -1;
  try {
    const result = await raceTimeout(
      (async () => {
        const owner = await db.meta.get("cacheOwner");
        const user = await db.meta.get("currentUser");
        return {
          owner: principalOf(owner?.value),
          user: principalOf(user?.value),
          outbox: await db.dispatchOutbox.count(),
          pending: await db.pendingEntries.count(),
        };
      })(),
      200,
    );
    if (result !== "timeout") {
      idbOwner = result.owner;
      idbCurrentUser = result.user;
      idbOutbox = result.outbox;
      idbPending = result.pending;
    }
  } catch {}
  const epoch = readEpochRaw(origin);
  const meta = readSqliteMeta(origin, epoch);
  return {
    idbOwner,
    idbCurrentUser,
    idbOutbox,
    idbPending,
    epoch: describeEpoch(epoch),
    sqliteOwner: meta ? principalOf(meta.cacheOwner) : "no-file",
    sqliteCurrentUser: meta ? principalOf(meta.currentUser) : "no-file",
    sqliteThreadUnread: meta
      ? meta.threadUnread === undefined
        ? "-"
        : JSON.stringify(meta.threadUnread)
      : "no-file",
  };
}

export function stateOf(origin: TraceOrigin, target: TraceWindow): string {
  const client = target.client;
  if (target.closed) return "closed";
  if (!client || !target.booted)
    return target.__CODECAST_ELECTRON__?.isWarmSpare ? "warmSpare" : "cold";
  if (origin.draining(target) > 0) return "draining";
  if (client.isMemoryFallback()) return "fallback";
  if (authPrincipal.current() === null) return "signedOut";
  if (client.holdsLock()) return "ready(owner)";
  const attached = origin.hideEpoch(() => client.currentEpoch());
  if (!attached) return "idle";
  const served = origin.windows.some(
    (other) =>
      other !== target &&
      !other.closed &&
      other.client?.holdsLock() &&
      epochId(origin.hideEpoch(() => other.client!.currentEpoch())!) ===
        epochId(attached),
  );
  return served ? "ready(peer)" : "waiting";
}

export async function step(
  origin: TraceOrigin,
  target: TraceWindow,
  event: string,
  run: () => unknown,
): Promise<Observation> {
  const from = stateOf(origin, target);
  const before = await observe(origin);
  const previous = origin.active;
  origin.active = target;
  (globalThis as { window?: unknown }).window = target;
  if (/^(boot|read|reload)/.test(event)) target.booted = true;
  if (event === "close") target.closed = true;
  try {
    await run();
    await settle();
  } finally {
    origin.active = previous;
  }
  const after = await observe(origin);
  const writes = (Object.keys(after) as (keyof Observation)[])
    .filter((key) => after[key] !== before[key])
    .map((key) => `${key}=${after[key]}`);
  origin.triples.push({
    window: target.name,
    from,
    event,
    to: stateOf(origin, target),
    writes,
  });
  return after;
}

export function signedInState(principal: string, threadUnread = 0) {
  return {
    currentUser: { _id: principal },
    threadUnread: { count: threadUnread },
    pending: {},
  };
}

export function metaPatches() {
  return [
    { op: "replace" as const, path: ["currentUser"], value: null },
    { op: "replace" as const, path: ["threadUnread"], value: null },
  ];
}

function hookTimeline(
  origin: TraceOrigin,
  drains: Map<object, TraceWindow | null>,
): () => void {
  const onCreate = (key: unknown, row: { key?: string; value?: unknown }) => {
    const name = typeof key === "string" ? key : row?.key;
    if (name === "cacheOwner" || name === "currentUser")
      origin.timeline.push(`idb:${name}=${principalOf(row?.value)}`);
  };
  const onUpdate = (
    mods: Record<string, unknown>,
    key: unknown,
    row: { key?: string; value?: unknown },
  ) => {
    const name = typeof key === "string" ? key : row?.key;
    if (name !== "cacheOwner" && name !== "currentUser") return;
    const next =
      "value" in mods
        ? principalOf(mods.value)
        : "value.principal" in mods
          ? String(mods["value.principal"])
          : principalOf(row?.value);
    origin.timeline.push(`idb:${name}=${next}`);
  };
  db.meta.hook("creating", onCreate);
  db.meta.hook("updating", onUpdate);
  const originalDelete = db.delete.bind(db);
  db.delete = ((...args: Parameters<typeof db.delete>) => {
    origin.timeline.push("idb:delete");
    return originalDelete(...args);
  }) as typeof db.delete;
  type Spawned = {
    postMessage(message: unknown): void;
    terminate(): void;
  };
  const Spawn = globalThis.Worker as unknown as new () => Spawned;
  let held = false;
  const queues = new Map<object, unknown[]>();
  const terminated = new WeakSet<object>();
  class TimelineWorker extends Spawn {
    postMessage(message: unknown) {
      const command = message as { type?: string; epoch?: CacheEpoch };
      if (command?.type === "init" && command.epoch)
        origin.timeline.push(`worker:init=${describeEpoch(command.epoch)}`);
      if (command?.type === "close") drains.set(this, origin.active);
      if (held) {
        queues.set(this, [...(queues.get(this) ?? []), message]);
        return;
      }
      super.postMessage(message);
    }
    terminate() {
      terminated.add(this);
      drains.delete(this);
      queues.delete(this);
      super.terminate();
    }
  }
  (globalThis as { Worker?: unknown }).Worker = TimelineWorker;
  origin.holdWorkerMessages = (hold: boolean) => {
    held = hold;
    if (hold) return;
    for (const [worker, messages] of queues) {
      if (terminated.has(worker)) continue;
      for (const message of messages)
        Spawn.prototype.postMessage.call(worker, message);
    }
    queues.clear();
  };
  return () => {
    db.meta.hook("creating").unsubscribe(onCreate);
    db.meta.hook("updating").unsubscribe(onUpdate);
    db.delete = originalDelete;
  };
}

export function browserAdapters(): Pick<
  Parameters<typeof createSqliteWorkerClient>[0],
  "epochStore" | "locks" | "channelTransport" | "spawnWorker" | "opfsSupported"
> {
  return {
    epochStore: {
      read() {
        try {
          return parseCacheEpoch(
            localStorage.getItem(SQLITE_EPOCH_STORAGE_KEY),
          );
        } catch {
          return null;
        }
      },
      write(epoch) {
        try {
          localStorage.setItem(SQLITE_EPOCH_STORAGE_KEY, JSON.stringify(epoch));
          return true;
        } catch {
          return false;
        }
      },
      subscribe(listener) {
        const target = window as unknown as EventTarget;
        const handler = (event: Event) => {
          const { key, newValue } = event as Event & {
            key: string | null;
            newValue: string | null;
          };
          if (key !== SQLITE_EPOCH_STORAGE_KEY) return;
          listener(parseCacheEpoch(newValue));
        };
        target.addEventListener("storage", handler);
        return () => target.removeEventListener("storage", handler);
      },
    },
    locks: {
      request(name, signal, onAcquired) {
        return (navigator as unknown as { locks: LockManager }).locks
          .request(name, { mode: "exclusive", signal }, onAcquired)
          .then(() => undefined);
      },
    },
    channelTransport: {
      open(channelName, onMessage) {
        const channel = new BroadcastChannel(channelName);
        const handler = (event: MessageEvent) => onMessage(event.data);
        channel.addEventListener("message", handler);
        return {
          post: (data) => channel.postMessage(data),
          close() {
            channel.removeEventListener("message", handler);
            channel.close();
          },
        };
      },
    },
    spawnWorker: (_epoch, onMessage, onError) => {
      const worker = new Worker("worker.ts");
      worker.onmessage = (event) => onMessage(event.data);
      worker.onerror = (event) => onError(event.message || "Worker error");
      return {
        postMessage: (message) => worker.postMessage(message),
        terminate: () => worker.terminate(),
      };
    },
    opfsSupported: () => true,
  };
}

export function startClientWithSchema(
  origin: TraceOrigin,
  target: TraceWindow,
  schemaVersion: number,
): SqliteWorkerCacheClient {
  return inWindow(origin, target, () => {
    target.client = createSqliteWorkerClient({
      auth: authPrincipal,
      schemaVersion,
      journal: createIdbJournalBridge(),
      ...browserAdapters(),
    });
    return target.client;
  });
}
