import { ScopeCommitFailure } from "../scope-commit";
import type { AuthPrincipalTracker } from "@platform/auth/web";
import {
  cacheEvictionsFor,
  withCacheEvictions,
  withoutEvictionPatches,
} from "../cache-eviction";
import type { CacheStorage, ScopeStorage } from "./storage";

export function createLazySqliteStorage(
  loadModule: () => Promise<{ getSqliteCacheStorage(): CacheStorage }>,
  syncFallback: Pick<
    CacheStorage,
    "outboxAccountId" | "persistPendingMessageChanges" | "setHydrating"
  >,
  auth: Pick<AuthPrincipalTracker, "current" | "epoch">,
): () => CacheStorage {
  type QueuedCall = {
    owner: { principal: string; authEpoch: number } | null;
    run: (storage: CacheStorage) => void;
    discard?: () => void;
  };
  let instance: CacheStorage | null = null;
  let loaded: CacheStorage | null = null;
  let loading: Promise<CacheStorage> | null = null;
  const queuedSync: QueuedCall[] = [];

  const queueForOwner = (
    run: QueuedCall["run"],
    discard?: QueuedCall["discard"],
    onLoadError?: (error: unknown) => void,
  ) => {
    const principal = auth.current();
    if (principal === null) {
      discard?.();
      return;
    }
    const call: QueuedCall = {
      owner: { principal, authEpoch: auth.epoch() },
      run,
      discard,
    };
    queuedSync.push(call);
    void ensureLoaded().catch((error: unknown) => {
      if (!onLoadError) return;
      const index = queuedSync.indexOf(call);
      if (index !== -1) queuedSync.splice(index, 1);
      onLoadError(error);
    });
  };

  const stillOwned = ({ owner }: QueuedCall) =>
    owner === null ||
    (owner.principal === auth.current() && owner.authEpoch === auth.epoch());

  const ensureLoaded = (): Promise<CacheStorage> => {
    if (loaded) return Promise.resolve(loaded);
    if (!loading) {
      loading = loadModule()
        .then((mod) => {
          const storage = mod.getSqliteCacheStorage();
          const pending = queuedSync.splice(0, queuedSync.length);
          for (const call of pending) {
            if (stillOwned(call)) call.run(storage);
            else call.discard?.();
          }
          loaded = storage;
          return storage;
        })
        .catch((error) => {
          loading = null;
          throw error;
        });
    }
    return loading;
  };

  return () => {
    if (!instance) {
      instance = {
        get scopeStorage(): ScopeStorage {
          return {
            loadRecords: async (fence) =>
              selectedScopeStorage(await ensureLoaded()).loadRecords(fence),
            loadReplica: async (fence) =>
              selectedScopeStorage(await ensureLoaded()).loadReplica(fence),
            commit: async (...args) =>
              selectedScopeStorage(await ensureLoaded()).commit(...args),
            onRotation(callback) {
              if (loaded)
                return (
                  loaded.scopeStorage?.onRotation?.(callback) ?? (() => {})
                );
              let active = true;
              let stop: (() => void) | undefined;
              void ensureLoaded()
                .then((storage) => {
                  if (active)
                    stop = storage.scopeStorage?.onRotation?.(callback);
                })
                .catch(() => {});
              return () => {
                active = false;
                stop?.();
              };
            },
          };
        },
        loadOutboxStrict: async () => strictOutbox(await ensureLoaded()),
        loadCache: async (keys, context) =>
          (await ensureLoaded()).loadCache(keys, context),
        loadPaintCache: async () => (await ensureLoaded()).loadPaintCache(),
        setHydrating(value) {
          syncFallback.setHydrating(value);
          if (loaded) loaded.setHydrating(value);
          else {
            queuedSync.push({
              owner: null,
              run: (storage) => storage.setHydrating(value),
            });
            void ensureLoaded().catch(() => {});
          }
        },
        writePatches(patches, state) {
          if (loaded) return loaded.writePatches(patches, state);
          const evictions = cacheEvictionsFor(
            patches,
            state as Record<string, any>,
          );
          const filtered = withoutEvictionPatches(patches, evictions);
          queueForOwner((storage) =>
            withCacheEvictions(evictions, () =>
              storage.writePatches(filtered, state),
            ),
          );
        },
        async flushPersistence() {
          const storage = await ensureLoaded();
          await storage.flushPersistence();
        },
        loadConversationMessages: async (conversationId) =>
          (await ensureLoaded()).loadConversationMessages(conversationId),
        deleteConversationMessages(ids) {
          if (loaded) return loaded.deleteConversationMessages(ids);
          const completion = Promise.withResolvers<void>();
          queueForOwner(
            (storage) => {
              void storage
                .deleteConversationMessages(ids)
                .then(completion.resolve, completion.reject);
            },
            completion.resolve,
            completion.reject,
          );
          return completion.promise;
        },
        writeConversationMessages(conversationId, messages, pagination) {
          if (loaded) {
            loaded.writeConversationMessages(
              conversationId,
              messages,
              pagination,
            );
            return;
          }
          queueForOwner((storage) =>
            storage.writeConversationMessages(
              conversationId,
              messages,
              pagination,
            ),
          );
        },
        writeConversationUserMessages(conversationId, messages) {
          if (loaded) {
            loaded.writeConversationUserMessages(conversationId, messages);
            return;
          }
          queueForOwner((storage) =>
            storage.writeConversationUserMessages(conversationId, messages),
          );
        },
        enqueueDispatch: async (entry) =>
          (await ensureLoaded()).enqueueDispatch(entry),
        removeDispatch: async (...args) =>
          (await ensureLoaded()).removeDispatch(...args),
        loadOutbox: async () => (await ensureLoaded()).loadOutbox(),
        outboxAccountId: () =>
          loaded ? loaded.outboxAccountId() : syncFallback.outboxAccountId(),
        persistPendingMessageChanges(before, after, ownerId) {
          if (loaded) {
            return loaded.persistPendingMessageChanges(before, after, ownerId);
          }
          return syncFallback.persistPendingMessageChanges(
            before,
            after,
            ownerId,
          );
        },
        async purgeLocalCache(options) {
          if (!loaded) {
            const kept = queuedSync.filter(({ owner }) => owner === null);
            for (const call of queuedSync)
              if (call.owner !== null) call.discard?.();
            queuedSync.splice(0, queuedSync.length, ...kept);
          }
          return (await ensureLoaded()).purgeLocalCache(options);
        },
        deleteInvalidatedDocDetails: async (ids, current, archive) =>
          (await ensureLoaded()).deleteInvalidatedDocDetails?.(
            ids,
            current,
            archive,
          ) ?? [],
        readCachedDocDetails: async () =>
          (await ensureLoaded()).readCachedDocDetails?.() ?? [],
        persistedDocDetailWorkspace: (id) =>
          loaded?.persistedDocDetailWorkspace?.(id),
        compactPersistedDocDetails: (ids) => {
          loaded?.compactPersistedDocDetails?.(ids);
        },
      };
    }
    return instance;
  };
}

function selectedScopeStorage(storage: CacheStorage) {
  if (!storage.scopeStorage) throw new ScopeCommitFailure("storage");
  return storage.scopeStorage;
}

function strictOutbox(storage: CacheStorage) {
  if (!storage.loadOutboxStrict) throw new ScopeCommitFailure("storage");
  return storage.loadOutboxStrict();
}

export function forwardCacheStorage(
  getStorage: () => CacheStorage,
): Omit<CacheStorage, "loadPaintCacheSync"> {
  const forward =
    <Args extends unknown[], Result>(
      select: (storage: CacheStorage) => (...args: Args) => Result,
    ) =>
    (...args: Args): Result => {
      const storage = getStorage();
      return select(storage).apply(storage, args);
    };

  return {
    scopeStorage: {
      loadRecords: (fence) =>
        selectedScopeStorage(getStorage()).loadRecords(fence),
      loadReplica: (fence) =>
        selectedScopeStorage(getStorage()).loadReplica(fence),
      commit: (...args) => selectedScopeStorage(getStorage()).commit(...args),
      onRotation: (callback) =>
        selectedScopeStorage(getStorage()).onRotation?.(callback) ?? (() => {}),
    },
    loadOutboxStrict: () => strictOutbox(getStorage()),
    compactPersistedDocDetails: (ids) => {
      getStorage().compactPersistedDocDetails?.(ids);
    },
    deleteInvalidatedDocDetails: (ids, current, archive) => {
      const storage = getStorage();
      return storage.deleteInvalidatedDocDetails
        ? storage.deleteInvalidatedDocDetails(ids, current, archive)
        : Promise.resolve([]);
    },
    enqueueDispatch: forward((storage) => storage.enqueueDispatch),
    flushPersistence: forward((storage) => storage.flushPersistence),
    loadCache: forward((storage) => storage.loadCache),
    deleteConversationMessages: forward(
      (storage) => storage.deleteConversationMessages,
    ),
    loadConversationMessages: forward(
      (storage) => storage.loadConversationMessages,
    ),
    loadOutbox: forward((storage) => storage.loadOutbox),
    loadPaintCache: forward((storage) => storage.loadPaintCache),
    outboxAccountId: forward((storage) => storage.outboxAccountId),
    persistPendingMessageChanges: forward(
      (storage) => storage.persistPendingMessageChanges,
    ),
    persistedDocDetailWorkspace: (id) =>
      getStorage().persistedDocDetailWorkspace?.(id),
    purgeLocalCache: forward((storage) => storage.purgeLocalCache),
    readCachedDocDetails: () =>
      getStorage().readCachedDocDetails?.() ?? Promise.resolve([]),
    removeDispatch: forward((storage) => storage.removeDispatch),
    setHydrating: forward((storage) => storage.setHydrating),
    writeConversationMessages: forward(
      (storage) => storage.writeConversationMessages,
    ),
    writeConversationUserMessages: forward(
      (storage) => storage.writeConversationUserMessages,
    ),
    writePatches: forward((storage) => storage.writePatches),
  };
}
