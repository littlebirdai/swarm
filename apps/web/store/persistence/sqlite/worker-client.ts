import { recordCacheEvent } from "../../cache-events";
import {
  cacheEvictionsFor,
  withoutEvictionPatches,
} from "../../cache-eviction";
import { clearSnapshotDrops } from "../../idb-collection-diff";
import {
  bindCacheLifecycle,
  browserCacheAuth,
  browserEpochDirectories,
  type BrowserCacheTracker,
} from "./browser-transport";
import type { EpochDirectories } from "./epoch-ownership";
import { setHydrating as setPersistenceHydrating } from "../hydration";
import type { CacheStorage, CachedConversation } from "../storage";
import type { JournalBridge } from "./journal-bridge";
import {
  computeLatestTimestamp,
  createMemoryCacheFallback,
  replayBatchToMemory,
  type MemoryCacheStorage,
} from "./memory-fallback";
import { createEpochRequests } from "./epoch-requests";
import {
  accountKeyOf,
  hydratedEpochAfterLoad,
  rotatedEpochToRetry,
} from "./hydrated-epoch";
import { createWriteBuffer } from "./write-buffer";
import {
  findArchiveRestores,
  findPendingArchives,
  stripPendingArchives,
} from "./doc-detail-archives";
import {
  buildFlushPayload,
  dropBatchDocDetails,
  journalKeys,
  recordKnownState,
  type PendingWriteBatch,
} from "./patch-payload";
import {
  epochId,
  sameEpoch,
  SQLITE_WORKER_TIMEOUT_MS,
  type CacheEpoch,
  type ChannelTransport,
  type EpochStore,
  type LockAdapter,
  type WorkerSpawner,
} from "./protocol";
import { createWorkerConnection, WorkerRpcError } from "./worker-connection";
import {
  initialClientState,
  isClientClosed,
  isClientHydrating,
  isClientMemoryFallback,
  transitionClient,
  type ClientEvent,
  type ClientState,
} from "./client-machine";

export type SqliteWorkerClientDeps = {
  auth: BrowserCacheTracker;
  directories?: EpochDirectories | null;
  panel?: boolean;
  schemaVersion: number;
  epochStore: EpochStore;
  locks: LockAdapter | null;
  channelTransport: ChannelTransport | null;
  spawnWorker: WorkerSpawner;
  opfsSupported: () => boolean;
  journal: JournalBridge;
  workerTimeoutMs?: number;
  drainTimeoutMs?: number;
  now?: () => number;
  createId?: () => string;
  onFallbackToMemory?: (reason: string) => void;
};

export type SqliteWorkerCacheClient = CacheStorage & {
  close(): Promise<void> | undefined;
  currentEpoch(): CacheEpoch | null;
  holdsLock(): boolean;
  isMemoryFallback(): boolean;
};

const BUFFER_FLUSH_MS = 250;

export function createSqliteWorkerClient(
  deps: SqliteWorkerClientDeps,
): SqliteWorkerCacheClient {
  const {
    auth,
    schemaVersion,
    epochStore,
    locks,
    channelTransport,
    spawnWorker,
    opfsSupported,
    journal,
    workerTimeoutMs = SQLITE_WORKER_TIMEOUT_MS,
    now = () => Date.now(),
    createId = () => crypto.randomUUID(),
    onFallbackToMemory,
  } = deps;

  const memory: MemoryCacheStorage = createMemoryCacheFallback(auth);
  const knownIds = new Map<string, Set<string>>();
  const lastPersistedRows = new Map<string, Map<string, unknown>>();
  const lastPersistedMeta = new Map<string, unknown>();
  const docDetailWorkspaces = new Map<string, string | undefined>();
  const inFlightWrites = new Set<Promise<void>>();
  const buffer = createWriteBuffer(() =>
    accountKeyOf(connection.activeEpoch()),
  );
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let hydratedEpoch: CacheEpoch | null = null;
  let activeWrite: Promise<void> | null = null;
  let activeFlushBatch: PendingWriteBatch | null = null;
  let flushPendingAfterWrite = false;
  let purgeCount = 0;
  let closeDrain: Promise<void> | undefined;
  let clientState: ClientState = initialClientState(true);
  const dispatchClient = (event: ClientEvent) => {
    clientState = transitionClient(clientState, event);
  };
  const stillCurrent = (authEpoch: number, principal: string | null) =>
    !isClientClosed(clientState) &&
    authEpoch === auth.epoch() &&
    auth.current() === principal;
  const syncDocDetailWorkspacesFromShadow = () => {
    const shadow = lastPersistedRows.get("docDetails");
    if (!shadow) return;
    for (const [id, row] of shadow) {
      const ws = (row as { workspace?: unknown } | undefined)?.workspace;
      docDetailWorkspaces.set(id, typeof ws === "string" ? ws : undefined);
    }
  };
  const resetShadowState = () => {
    knownIds.clear();
    lastPersistedRows.clear();
    lastPersistedMeta.clear();
    docDetailWorkspaces.clear();
  };
  const clearPendingBatch = () => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    buffer.clear();
    dispatchClient({ type: "buffer-cleared" });
  };
  const trackWrite = (promise: Promise<void>) => {
    inFlightWrites.add(promise);
    void promise.finally(() => inFlightWrites.delete(promise));
  };
  const handleWorkerError = (epoch: CacheEpoch, error: unknown) => {
    if (
      error instanceof WorkerRpcError &&
      (error.code === "write-failed" ||
        error.code === "version-mismatch" ||
        (error.code === "owner-mismatch" &&
          epoch.principal !== null &&
          epoch.principal === auth.current()))
    ) {
      connection.handleEpochFailure(epoch);
    }
  };
  const rotateAfterLostWrite = (epoch: CacheEpoch, principal: string) => {
    const active = connection.activeEpoch();
    if (
      isClientClosed(clientState) ||
      auth.current() !== principal ||
      !sameEpoch(active, epoch)
    )
      return;
    connection.handleEpochFailure(epoch);
  };
  const writeBatchToMemory = (batch: PendingWriteBatch) => {
    if (
      !isClientMemoryFallback(clientState) ||
      isClientClosed(clientState) ||
      auth.current() !== batch.principal ||
      !buffer.holds(batch)
    )
      return;
    replayBatchToMemory(memory, batch);
  };
  const flushBatchNow = async (closingEpoch?: CacheEpoch): Promise<void> => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    const principal = auth.current();
    if (isClientClosed(clientState) && !closingEpoch) return;
    if (isClientMemoryFallback(clientState) || principal === null) {
      buffer.clear();
      dispatchClient({ type: "buffer-cleared" });
      return Promise.resolve();
    }
    if (activeWrite) {
      flushPendingAfterWrite = true;
      return activeWrite.then(() => flushBatchNow(closingEpoch));
    }
    const epoch = closingEpoch ?? (await connection.ensureActiveEpoch());
    if (
      !epoch ||
      auth.current() !== principal ||
      (closingEpoch && !sameEpoch(connection.activeEpoch(), epoch))
    )
      return;
    const batch = buffer.take();
    if (!batch || batch.principal !== principal) {
      dispatchClient({ type: "buffer-cleared" });
      return Promise.resolve();
    }
    if (batch.accountKey !== accountKeyOf(epoch)) {
      dispatchClient({ type: "buffer-cleared" });
      return Promise.resolve();
    }
    const built = buildFlushPayload({
      batch,
      knownIds,
      writeSyncMeta: hydratedEpoch !== null && sameEpoch(hydratedEpoch, epoch),
    });
    if (!built) {
      dispatchClient({ type: "buffer-cleared" });
      return Promise.resolve();
    }
    dispatchClient({ type: "flush-start" });
    activeFlushBatch = batch;
    const promise = requests
      .send(epoch, principal, "flushBatch", built.payload)
      .then(() => {
        built.commitShadow(knownIds, lastPersistedRows, lastPersistedMeta);
        syncDocDetailWorkspacesFromShadow();
        for (const key of built.dropKeys) clearSnapshotDrops(key);
      })
      .catch((error) => {
        if (sameEpoch(connection.activeEpoch(), epoch)) resetShadowState();
        if (isClientMemoryFallback(clientState)) return;
        if (auth.current() === principal && buffer.holds(batch))
          buffer.requeue(batch);
        if (
          error instanceof WorkerRpcError &&
          (error.code === "closed" || error.code === "timeout")
        ) {
          rotateAfterLostWrite(epoch, principal);
          return;
        }
        handleWorkerError(epoch, error);
      })
      .finally(() => {
        if (activeWrite === promise) {
          activeWrite = null;
          activeFlushBatch = null;
        }
        const hasMore = Boolean(buffer.current(principal));
        dispatchClient({ type: "flush-done", hasMoreBuffered: hasMore });
        if (
          (flushPendingAfterWrite || hasMore) &&
          !isClientClosed(clientState) &&
          !isClientMemoryFallback(clientState)
        ) {
          flushPendingAfterWrite = false;
          scheduleFlush();
        }
      });
    activeWrite = promise;
    trackWrite(promise);
    return promise;
  };
  const cacheAuth = browserCacheAuth(auth);
  const connection = createWorkerConnection({
    clientId: createId(),
    auth: cacheAuth,
    schemaVersion,
    epochStore,
    locks,
    channelTransport,
    spawnWorker,
    workerTimeoutMs,
    now,
    journal: journal.owner,
    panel: deps.panel,
    directories: opfsSupported()
      ? (deps.directories ?? browserEpochDirectories())
      : null,
    onStateChange(state) {
      if (state.kind === "memoryOnly") {
        if (isClientMemoryFallback(clientState)) return;
        dispatchClient({ type: "enter-memory-fallback", reason: state.reason });
        onFallbackToMemory?.(state.reason);
        if (activeFlushBatch) writeBatchToMemory(activeFlushBatch);
        const buffered = buffer.take();
        if (buffered) writeBatchToMemory(buffered);
      } else if (
        state.kind === "ready" &&
        isClientMemoryFallback(clientState)
      ) {
        dispatchClient({ type: "recover-sqlite" });
      }
    },
    onAccountClear() {
      clearPendingBatch();
      buffer.purge();
      resetShadowState();
      hydratedEpoch = null;
      void memory.purgeLocalCache();
    },
    onAttachment(change, epoch) {
      resetShadowState();
      hydratedEpoch =
        change === "copied" && hydratedEpoch
          ? epoch
          : change === "same"
            ? hydratedEpoch
            : null;
      buffer.followEpoch(epoch);
      if (epoch.principal && buffer.current(epoch.principal)) scheduleFlush();
    },
    flushBeforeDetach: () =>
      flushBatchNow(connection.activeEpoch() ?? undefined),
  });
  const requests = createEpochRequests({
    connection,
    auth,
    isOpen: () => !isClientClosed(clientState),
  });
  const scheduleFlush = () => {
    dispatchClient({ type: "buffer-write" });
    if (!flushTimer) {
      flushTimer = setTimeout(() => {
        void flushBatchNow();
      }, BUFFER_FLUSH_MS);
    }
  };

  const unbindWindowFlush =
    typeof window === "undefined"
      ? () => {}
      : bindCacheLifecycle(connection, cacheAuth);

  return {
    enqueueDispatch: journal.enqueueDispatch,
    removeDispatch: journal.removeDispatch,
    loadOutbox: journal.loadOutbox,
    outboxAccountId: journal.outboxAccountId,
    persistPendingMessageChanges: journal.persistPendingMessageChanges,

    setHydrating(value) {
      dispatchClient({ type: "set-hydrating", value });
      setPersistenceHydrating(value);
      memory.setHydrating(value);
    },

    async loadCache(keys, context = {}) {
      if (isClientClosed(clientState)) return null;
      const authEpoch = auth.epoch();
      const principal = await auth.resolve();
      if (!stillCurrent(authEpoch, principal)) return null;

      const wantsPendingArchives =
        principal !== null && (!keys || keys.includes("docDetails"));

      if (isClientMemoryFallback(clientState)) {
        const [memResult, journalResult, pendingArchives] = await Promise.all([
          memory.loadCache(keys, context),
          journal.loadJournalKeys(keys, context, principal),
          wantsPendingArchives ? findPendingArchives(journal, principal) : null,
        ]);
        if (!stillCurrent(authEpoch, principal)) return null;
        const merged = { ...(memResult ?? {}), ...journalResult };
        return stripPendingArchives(
          Object.keys(merged).length ? merged : null,
          pendingArchives,
          docDetailWorkspaces,
        );
      }

      if (principal === null) {
        await connection.ensureActiveEpoch();
        await journal.loadJournalKeys(keys, context, null);
        return null;
      }

      const epoch = await connection.ensureActiveEpoch();
      const [journalResult, pendingArchives] = await Promise.all([
        journal.loadJournalKeys(keys, context, principal),
        wantsPendingArchives ? findPendingArchives(journal, principal) : null,
      ]);
      if (!stillCurrent(authEpoch, principal)) return null;

      const wantsOnlyJournal =
        Array.isArray(keys) && keys.every((key) => journalKeys.has(key));
      if (wantsOnlyJournal || !epoch) {
        return Object.keys(journalResult).length ? journalResult : null;
      }

      const sqliteContext =
        journalResult.pending && context.pending === undefined
          ? { ...context, pending: journalResult.pending }
          : context;
      let sqliteResult: Record<string, any> | null = null;
      let target: CacheEpoch | null = epoch;
      for (let attempt = 0; target && attempt < 2; attempt++) {
        const sent: CacheEpoch = target;
        target = null;
        try {
          sqliteResult = await requests.send(sent, principal, "loadCache", {
            keys,
            context: sqliteContext,
          });
          hydratedEpoch = hydratedEpochAfterLoad(
            hydratedEpoch,
            sent,
            connection.activeEpoch(),
            keys,
          );
          recordKnownState(
            knownIds,
            lastPersistedRows,
            lastPersistedMeta,
            sqliteResult,
          );
          syncDocDetailWorkspacesFromShadow();
        } catch (error) {
          if (isClientMemoryFallback(clientState)) {
            const memResult = await memory.loadCache(keys, context);
            if (!stillCurrent(authEpoch, principal)) return null;
            const merged = { ...(memResult ?? {}), ...journalResult };
            return stripPendingArchives(
              Object.keys(merged).length ? merged : null,
              pendingArchives,
              docDetailWorkspaces,
            );
          }
          handleWorkerError(sent, error);
          sqliteResult = null;
          if (isClientClosed(clientState) || auth.current() !== principal)
            break;
          if (attempt === 0)
            target = rotatedEpochToRetry(
              hydratedEpoch,
              sent,
              connection.activeEpoch(),
              keys,
            );
        }
      }
      if (!stillCurrent(authEpoch, principal)) return null;
      const merged = { ...(sqliteResult ?? {}), ...journalResult };
      return stripPendingArchives(
        Object.keys(merged).length ? merged : null,
        pendingArchives,
        docDetailWorkspaces,
      );
    },

    async loadPaintCache() {
      return null;
    },

    writePatches(patches, state: Record<string, any>) {
      if (isClientClosed(clientState) || isClientHydrating(clientState)) return;
      const principal = auth.current();
      const stateOwner = state.currentUser?._id;
      if (
        principal === null ||
        (stateOwner !== undefined && stateOwner !== principal)
      )
        return;

      const evictions = cacheEvictionsFor(patches, state);
      patches = withoutEvictionPatches(patches, evictions);
      if (!patches.length) return;

      let pendingWrite: Promise<void> | undefined;
      if (patches.some(({ path }) => path[0] === "pending")) {
        pendingWrite = journal
          .writePendingEntries(patches, state.pending)
          .catch(() => {});
        trackWrite(pendingWrite);
      }

      if (isClientMemoryFallback(clientState)) {
        memory.writePatches(patches, state);
        return pendingWrite;
      }

      const batch = buffer.ensure(principal);
      batch.patches.push(...patches);
      for (const patch of patches) {
        const root = patch.path[0];
        if (typeof root === "string" && Object.hasOwn(state, root)) {
          batch.state[root] = state[root];
        }
      }
      if (state.currentUser?._id) batch.state.currentUser = state.currentUser;
      if (state.pending !== undefined) batch.state.pending = state.pending;
      if (state.liveInboxIdList !== undefined)
        batch.state.liveInboxIdList = state.liveInboxIdList;
      if (state.lastFocusedConversationId !== undefined)
        batch.state.lastFocusedConversationId = state.lastFocusedConversationId;
      for (const row of evictions) {
        let set = batch.evictions.get(row.key);
        if (!set) batch.evictions.set(row.key, (set = new Set()));
        set.add(row.id);
      }
      scheduleFlush();
      return pendingWrite;
    },

    async flushPersistence() {
      await closeDrain;
      await flushBatchNow();
      while (inFlightWrites.size > 0) {
        await Promise.all([...inFlightWrites]);
      }
      await memory.flushPersistence();
    },

    async loadConversationMessages(conversationId) {
      if (isClientClosed(clientState)) return null;
      const authEpoch = auth.epoch();
      const principal = await auth.resolve();
      if (!stillCurrent(authEpoch, principal)) return null;
      if (isClientMemoryFallback(clientState)) {
        const result = await memory.loadConversationMessages(conversationId);
        return stillCurrent(authEpoch, principal) ? result : null;
      }
      if (principal === null) {
        await connection.ensureActiveEpoch();
        return null;
      }

      const buffered = buffer
        .current(principal)
        ?.conversations.get(conversationId);
      if (buffered?.messages) {
        return {
          messages: [...buffered.messages.rows],
          pagination: buffered.messages.pagination,
          latestTimestamp: computeLatestTimestamp(buffered.messages.rows),
          userMessages: buffered.userMessages
            ? [...buffered.userMessages]
            : undefined,
        } satisfies CachedConversation;
      }

      const epoch = await connection.ensureActiveEpoch();
      if (!epoch) return null;
      try {
        const result = await requests.send(
          epoch,
          principal,
          "loadConversationMessages",
          { conversationId },
        );
        if (!stillCurrent(authEpoch, principal)) return null;
        if (buffered?.userMessages) {
          return {
            messages: result?.messages ?? [],
            pagination: result?.pagination,
            latestTimestamp: result?.latestTimestamp ?? 0,
            userMessages: [...buffered.userMessages],
          };
        }
        return result;
      } catch (error) {
        if (isClientMemoryFallback(clientState)) {
          const result = await memory.loadConversationMessages(conversationId);
          return stillCurrent(authEpoch, principal) ? result : null;
        }
        handleWorkerError(epoch, error);
        return null;
      }
    },

    writeConversationMessages(conversationId, messages, pagination) {
      if (isClientClosed(clientState) || isClientHydrating(clientState)) return;
      const principal = auth.current();
      if (principal === null) return;
      if (isClientMemoryFallback(clientState)) {
        memory.writeConversationMessages(conversationId, messages, pagination);
        return;
      }
      const batch = buffer.ensure(principal);
      const prev = batch.conversations.get(conversationId);
      batch.conversations.set(conversationId, {
        messages: { rows: messages, pagination },
        userMessages: prev?.userMessages,
      });
      scheduleFlush();
    },

    writeConversationUserMessages(conversationId, messages) {
      if (isClientClosed(clientState) || isClientHydrating(clientState)) return;
      const principal = auth.current();
      if (principal === null) return;
      if (isClientMemoryFallback(clientState)) {
        memory.writeConversationUserMessages(conversationId, messages);
        return;
      }
      const batch = buffer.ensure(principal);
      const prev = batch.conversations.get(conversationId);
      batch.conversations.set(conversationId, {
        messages: prev?.messages,
        userMessages: messages,
      });
      scheduleFlush();
    },

    async deleteInvalidatedDocDetails(ids, current, archive) {
      if (isClientClosed(clientState) || !ids.length) return [];
      const owner = archive?.accountId ?? auth.current();
      if (!owner) return [];
      const restores = await findArchiveRestores(journal, archive);
      if (isClientClosed(clientState) || auth.current() !== owner) return [];
      const initial = ids.filter((id) => !restores.has(id) && current(id));
      if (!initial.length) return [];
      const dropBuffered = (targetIds: string[]) => {
        const b = buffer.current(owner);
        if (b) dropBatchDocDetails(b, targetIds);
      };
      dropBuffered(initial);
      while (activeWrite) await activeWrite;
      if (isClientClosed(clientState) || auth.current() !== owner) return [];
      const confirmed = initial.filter((id) => current(id));
      if (!confirmed.length) return [];
      dropBuffered(confirmed);
      const startAuthEpoch = auth.epoch();
      const startPurgeCount = purgeCount;
      if (isClientMemoryFallback(clientState)) {
        return memory.deleteInvalidatedDocDetails?.(confirmed, current) ?? [];
      }
      const epoch = await connection.ensureActiveEpoch();
      if (!epoch) return [];
      let releaseActive!: () => void;
      const writeSlot = new Promise<void>((resolve) => {
        releaseActive = resolve;
      });
      activeWrite = writeSlot;
      trackWrite(writeSlot);
      try {
        const deleted = await requests.send(epoch, owner, "deleteDocDetails", {
          ids: confirmed,
        });
        const known = knownIds.get("docDetails");
        const shadow = lastPersistedRows.get("docDetails");
        for (const id of deleted) {
          known?.delete(id);
          shadow?.delete(id);
          docDetailWorkspaces.delete(id);
        }
        return deleted;
      } catch (error) {
        if (isClientMemoryFallback(clientState)) {
          if (
            !stillCurrent(startAuthEpoch, owner) ||
            purgeCount !== startPurgeCount
          )
            return [];
          return memory.deleteInvalidatedDocDetails?.(confirmed, current) ?? [];
        }
        if (
          error instanceof WorkerRpcError &&
          (error.code === "closed" || error.code === "timeout")
        ) {
          rotateAfterLostWrite(epoch, owner);
          return [];
        }
        handleWorkerError(epoch, error);
        return [];
      } finally {
        if (activeWrite === writeSlot) activeWrite = null;
        releaseActive();
      }
    },

    async readCachedDocDetails() {
      if (isClientClosed(clientState)) return [];
      const authEpoch = auth.epoch();
      const principal = await auth.resolve();
      if (!stillCurrent(authEpoch, principal)) return [];
      if (isClientMemoryFallback(clientState)) {
        const refs = (await memory.readCachedDocDetails?.()) ?? [];
        return stillCurrent(authEpoch, principal) ? refs : [];
      }
      if (principal === null) {
        await connection.ensureActiveEpoch();
        return [];
      }
      const epoch = await connection.ensureActiveEpoch();
      if (!epoch) return [];
      try {
        const refs = await requests.send(
          epoch,
          principal,
          "readDocDetailRefs",
          {},
        );
        if (!stillCurrent(authEpoch, principal)) return [];
        docDetailWorkspaces.clear();
        for (const ref of refs) docDetailWorkspaces.set(ref._id, ref.workspace);
        return refs;
      } catch (error) {
        if (isClientMemoryFallback(clientState)) {
          const refs = (await memory.readCachedDocDetails?.()) ?? [];
          return stillCurrent(authEpoch, principal) ? refs : [];
        }
        handleWorkerError(epoch, error);
        return [];
      }
    },

    persistedDocDetailWorkspace(id) {
      if (isClientClosed(clientState)) return undefined;
      const principal = auth.current();
      if (principal === null) return undefined;
      if (isClientMemoryFallback(clientState))
        return memory.persistedDocDetailWorkspace?.(id);
      const active = connection.activeEpoch();
      if (active && active.principal !== principal) return undefined;
      const row = lastPersistedRows.get("docDetails")?.get(id) as
        | { workspace?: unknown }
        | undefined;
      if (row)
        return typeof row.workspace === "string" ? row.workspace : undefined;
      return docDetailWorkspaces.get(id);
    },

    compactPersistedDocDetails(ids) {
      if (isClientMemoryFallback(clientState)) {
        memory.compactPersistedDocDetails?.(ids);
        return;
      }
      const shadow = lastPersistedRows.get("docDetails");
      for (const id of ids) {
        const row = shadow?.get(id) as { workspace?: unknown } | undefined;
        const workspace =
          typeof row?.workspace === "string"
            ? row.workspace
            : docDetailWorkspaces.get(id);
        if (row && shadow) shadow.set(id, { _id: id, workspace });
        if (workspace !== undefined) docDetailWorkspaces.set(id, workspace);
      }
    },

    async purgeLocalCache(options) {
      if (isClientClosed(clientState)) return;
      const keep = options?.keepPendingInputFor ?? null;
      recordCacheEvent("purge", {
        engine: isClientMemoryFallback(clientState)
          ? "memory"
          : "sqlite-worker",
        reason: options?.reason ?? "unspecified",
        keepPendingInputFor: keep,
        ...options?.detail,
      });
      clearPendingBatch();
      purgeCount++;
      buffer.purge();
      resetShadowState();
      hydratedEpoch = null;
      await memory.purgeLocalCache(options);
      const principal = auth.current();
      await connection.purge({
        kind:
          principal === null
            ? "signOut"
            : options?.reason === "left-account"
              ? "switch"
              : "reset",
        principal,
      });
    },

    close() {
      if (isClientClosed(clientState)) return closeDrain;
      unbindWindowFlush();
      closeDrain = connection.close();
      dispatchClient({ type: "close" });
      const clear = () => {
        clearPendingBatch();
        resetShadowState();
        hydratedEpoch = null;
      };
      if (closeDrain) return (closeDrain = closeDrain.finally(clear));
      clear();
    },

    currentEpoch: () => connection.currentEpoch(),
    holdsLock: () => connection.holdsLock(),
    isMemoryFallback: () => isClientMemoryFallback(clientState),
  };
}
