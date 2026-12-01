import { expect, mock, test } from "bun:test";
import * as web from "../idb-cache";
import * as native from "../idb-cache.native";
import { createLazySqliteStorage } from "./storage-bindings";
import type { CacheStorage } from "./storage";

const aliases = [
  ["deleteConversationMessages", "deleteConversationMessages"],
  ["enqueueDispatch", "enqueueDispatch"],
  ["flushPersistence", "flushPersistence"],
  ["loadCache", "loadCache"],
  ["loadConversationMessages", "loadConversationMessages"],
  ["loadOutbox", "loadOutbox"],
  ["outboxAccountId", "outboxAccountId"],
  ["persistPendingMessageChanges", "persistPendingMessageChanges"],
  ["purgeLocalCache", "purgeLocalCache"],
  ["removeDispatch", "removeDispatch"],
  ["setHydrating", "setHydrating"],
  ["writeConversationMessages", "writeConversationMessages"],
  ["writeConversationUserMessages", "writeConversationUserMessages"],
  ["writePatches", "writePatchesToIDB"],
] as const satisfies ReadonlyArray<
  readonly [keyof CacheStorage, keyof typeof web & keyof typeof native]
>;

for (const [platform, module] of [
  ["web", web],
  ["native", native],
] as const) {
  for (const [method, alias] of aliases) {
    test(`${platform} ${alias} follows its cache instance method`, () => {
      const storage = module.cacheStorage;
      const original = storage[method];
      const result = { method };
      const call = mock((..._args: unknown[]) => result);
      expect(Reflect.set(storage, method, call)).toBe(true);
      try {
        const args = [{ first: method }, { second: method }, { third: method }];
        expect(Reflect.apply(module[alias], undefined, args)).toBe(result);
        expect(call).toHaveBeenCalledWith(...args);
      } finally {
        Reflect.set(storage, method, original);
      }
    });
  }
}

test("native paint reads follow the cache instance", async () => {
  const storage = native.cacheStorage;
  const original = storage.loadPaintCacheSync;
  const result = { sessions: {} };
  storage.loadPaintCacheSync = () => result;
  try {
    expect(native.loadPaintCacheSync()).toBe(result);
    expect(await storage.loadPaintCache()).toBe(result);
  } finally {
    storage.loadPaintCacheSync = original;
  }
});

function deferredSqliteModule(overrides: Partial<CacheStorage> = {}) {
  const writes: string[] = [];
  const purges: number[] = [];
  const module = Promise.withResolvers<{
    getSqliteCacheStorage(): CacheStorage;
  }>();
  const storage = {
    setHydrating() {},
    writePatches: () => {
      writes.push("patches");
    },
    writeConversationMessages: () => {
      writes.push("messages");
    },
    writeConversationUserMessages: () => {
      writes.push("userMessages");
    },
    deleteConversationMessages: async (ids: readonly string[]) => {
      writes.push(`delete:${ids.join(",")}`);
    },
    purgeLocalCache: async () => {
      purges.push(writes.length);
    },
    flushPersistence: async () => {},
    ...overrides,
  } as unknown as CacheStorage;
  return {
    writes,
    purges,
    load: () => module.promise,
    resolve: () => module.resolve({ getSqliteCacheStorage: () => storage }),
  };
}

function switchableAuth(principal: string | null) {
  let current = principal;
  let epoch = 0;
  return {
    current: () => current,
    epoch: () => epoch,
    switchTo(next: string | null) {
      current = next;
      epoch++;
    },
  };
}

const syncFallback = {
  outboxAccountId: () => null,
  persistPendingMessageChanges() {},
  setHydrating() {},
};

test("writes queued before the SQLite module loads replay only for the account that made them", async () => {
  const sqlite = deferredSqliteModule();
  const auth = switchableAuth("userA");
  const storage = createLazySqliteStorage(sqlite.load, syncFallback, auth)();
  storage.writePatches([], { sessions: {} });
  storage.writeConversationMessages("conversation", [], {});
  storage.writeConversationUserMessages("conversation", []);
  auth.switchTo("userB");
  storage.writeConversationMessages("conversation", [], {});
  sqlite.resolve();
  await storage.flushPersistence();

  expect(sqlite.writes).toEqual(["messages"]);
});

test("a purge before the SQLite module loads drops the queued writes", async () => {
  const sqlite = deferredSqliteModule();
  const storage = createLazySqliteStorage(
    sqlite.load,
    syncFallback,
    switchableAuth("userA"),
  )();
  storage.writeConversationMessages("conversation", [], {});
  const purge = storage.purgeLocalCache({ reason: "sign-out" });
  sqlite.resolve();
  await purge;

  expect(sqlite.writes).toEqual([]);
  expect(sqlite.purges).toEqual([0]);
});

test("a signed-out write does not start loading storage or replay on sign-in", async () => {
  const sqlite = deferredSqliteModule();
  const auth = switchableAuth(null);
  let loads = 0;
  const storage = createLazySqliteStorage(
    () => {
      loads++;
      return sqlite.load();
    },
    syncFallback,
    auth,
  )();
  storage.writeConversationMessages("conversation", [], {});
  expect(loads).toBe(0);
  auth.switchTo("userA");
  sqlite.resolve();
  await storage.flushPersistence();
  expect(sqlite.writes).toEqual([]);
});

test("the same account returning after sign-out cannot replay its previous session's queued writes", async () => {
  const sqlite = deferredSqliteModule();
  const auth = switchableAuth("userA");
  const storage = createLazySqliteStorage(sqlite.load, syncFallback, auth)();
  storage.writeConversationMessages("conversation", [], {});
  auth.switchTo(null);
  auth.switchTo("userA");
  storage.writeConversationUserMessages("conversation", []);
  sqlite.resolve();
  await storage.flushPersistence();
  expect(sqlite.writes).toEqual(["userMessages"]);
});

test("lazy SQLite removal forwards its explicit account after loading", async () => {
  const remove = mock(async (_id: string, _accountId?: string) => {});
  const cache = { removeDispatch: remove } as unknown as CacheStorage;
  const storage = createLazySqliteStorage(
    async () => ({ getSqliteCacheStorage: () => cache }),
    syncFallback,
    switchableAuth("different-account"),
  )();
  await storage.removeDispatch("dispatch", "owning-account");
  expect(remove).toHaveBeenCalledWith("dispatch", "owning-account");
});

test("lazy transcript deletion replays in order only for its auth epoch", async () => {
  const sqlite = deferredSqliteModule();
  const auth = switchableAuth(null);
  const storage = createLazySqliteStorage(sqlite.load, syncFallback, auth)();
  await storage.deleteConversationMessages(["signed-out"]);
  auth.switchTo("userA");
  const stale = storage.deleteConversationMessages(["stale"]);
  auth.switchTo(null);
  auth.switchTo("userA");
  storage.writeConversationMessages("current", [], {});
  const deletion = storage.deleteConversationMessages(["current"]);
  storage.writeConversationUserMessages("current", []);
  sqlite.resolve();
  await Promise.all([stale, deletion]);

  expect(sqlite.writes).toEqual(["messages", "delete:current", "userMessages"]);
});

test("purging lazy SQLite settles and discards pending transcript deletion", async () => {
  const sqlite = deferredSqliteModule();
  const storage = createLazySqliteStorage(
    sqlite.load,
    syncFallback,
    switchableAuth("userA"),
  )();
  const deletion = storage.deleteConversationMessages(["pending"]);
  const purge = storage.purgeLocalCache({ reason: "sign-out" });
  await deletion;
  sqlite.resolve();
  await purge;
  expect(sqlite.writes).toEqual([]);
});

test("a lazy SQLite scope rotation subscription forwards and can be removed", async () => {
  const callbacks = new Set<() => void>();
  const sqlite = deferredSqliteModule({
    scopeStorage: {
      loadRecords: async () => ({ cursors: {}, tombstones: {}, deferred: {} }),
      loadReplica: async () => ({
        records: { cursors: {}, tombstones: {}, deferred: {} },
        rows: {},
      }),
      commit: async () => ({ rows: [], deferrals: {} }),
      onRotation(callback) {
        callbacks.add(callback);
        return () => {
          callbacks.delete(callback);
        };
      },
    },
  });
  const storage = createLazySqliteStorage(
    sqlite.load,
    syncFallback,
    switchableAuth("owner"),
  )();
  const notify = mock(() => {});
  const unsubscribe = storage.scopeStorage!.onRotation!(notify);
  const cancelled = storage.scopeStorage!.onRotation!(() => {
    throw new Error("cancelled listener");
  });
  cancelled();
  sqlite.resolve();
  await storage.flushPersistence();
  for (const callback of callbacks) callback();
  expect(notify).toHaveBeenCalledTimes(1);
  unsubscribe();
  expect(callbacks.size).toBe(0);
});
