import type { SqliteWorkerClientDeps } from "./worker-client-deps";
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
} from "./browser-transport";
import { setHydrating as setPersistenceHydrating } from "../hydration";
import type { CacheStorage, CachedConversation } from "../storage";
import {
  computeLatestTimestamp,
  createMemoryCacheFallback,
  type MemoryCacheStorage,
} from "./memory-fallback";
import { createEpochRequests } from "./epoch-requests";
import {
  accountKeyOf,
  rotatedEpochToRetry,
  readsSyncCursor,
  canBackCursor,
  fullCursorPatches,
} from "./cursor-backing";
import { createWriteBuffer, stagePatches } from "./write-buffer";
import { encode } from "./schema";
import { createResetCapture } from "./reset-capture";
import { deleteInvalidatedDetails } from "./retry-detail-delete";
import {
  findPendingArchives,
  stripPendingArchives,
} from "./doc-detail-archives";
import {
  buildFlushPayload,
  journalKeys,
  recordKnownState,
  type PendingWriteBatch,
} from "./patch-payload";
import {
  epochId,
  sameEpoch,
  SQLITE_WORKER_TIMEOUT_MS,
  type CacheEpoch,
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
import type { SqliteWorkerClientDeps } from "./worker-client-deps";
export type SqliteWorkerCacheClient = CacheStorage & {
  close(): Promise<void> | undefined;
  claim(): void;
  adoptCursor(source: "feed" | "replica"): void;
  backCursor(): void;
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
  const buffer = createWriteBuffer();
  journal.setRetryEligible?.(false);
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let cursorFile: CacheEpoch | null = null;
  let cursorVersion = 0;
  let cursorSource: "none" | "file" | "feed" | "replica" = "none";
  let activeWrite: Promise<void> | null = null;
  let connectionChanged = Promise.withResolvers<void>();
  let activeFlushBatch: PendingWriteBatch | null = null;
  let purgeCount = 0;
  const resetCapture = createResetCapture({
    auth,
    memory,
    journal,
    pending: (principal) => [activeFlushBatch, buffer.current(principal)],
    readStore: () => deps.cursorState?.()?.state,
  });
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
    for (const [id, row] of lastPersistedRows.get("docDetails") ?? []) {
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
    if (!(error instanceof WorkerRpcError)) return;
    const { code } = error;
    if (
      code === "quota-exceeded" ||
      code === "write-failed" ||
      code === "version-mismatch" ||
      (code === "owner-mismatch" &&
        epoch.principal &&
        epoch.principal === auth.current())
    )
      connection.handleEpochFailure(epoch, code === "quota-exceeded");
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
  const performFlush = async (closingEpoch?: CacheEpoch): Promise<void> => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    const principal = auth.current();
    const authEpoch = auth.epoch();
    if (isClientClosed(clientState) && !closingEpoch) return;
    if (principal === null && connection.snapshot().kind === "tokenHold")
      return;
    if (isClientMemoryFallback(clientState) || principal === null) {
      buffer.clear();
      dispatchClient({ type: "buffer-cleared" });
      return Promise.resolve();
    }
    const epoch = closingEpoch ?? (await connection.ensureActiveEpoch());
    if (
      !epoch ||
      epoch.principal !== principal ||
      auth.epoch() !== authEpoch ||
      auth.current() !== principal ||
      (closingEpoch
        ? !sameEpoch(connection.activeEpoch(), epoch)
        : isClientClosed(clientState))
    )
      return;
    const candidate =
      !closingEpoch &&
      !isClientHydrating(clientState) &&
      !sameEpoch(cursorFile, epoch) &&
      connection.snapshot().kind === "ready"
        ? deps.cursorState?.()
        : undefined;
    const fullWrite = canBackCursor(candidate) ? candidate : undefined;
    const backingVersion = cursorVersion;
    if (fullWrite)
      stagePatches(
        buffer.ensure(principal),
        fullCursorPatches(fullWrite),
        fullWrite.state,
        [],
      );
    const batch = buffer.take();
    if (
      !batch ||
      batch.principal !== principal ||
      batch.accountKey !== accountKeyOf(epoch)
    ) {
      dispatchClient({ type: "buffer-cleared" });
      return;
    }
    let built: ReturnType<typeof buildFlushPayload>;
    try {
      built = buildFlushPayload({
        batch,
        knownIds,
        authEpoch,
        writeSyncMeta: Boolean(fullWrite) || sameEpoch(cursorFile, epoch),
      });
      if (built) encode(built.payload, "flush batch");
    } catch {
      cursorFile = null;
      connection.handleEpochFailure(epoch);
      dispatchClient({ type: "buffer-cleared" });
      return;
    }
    if (!built) {
      dispatchClient({ type: "buffer-cleared" });
      return Promise.resolve();
    }
    dispatchClient({ type: "flush-start" });
    activeFlushBatch = batch;
    return requests
      .send(epoch, principal, "flushBatch", built.payload)
      .then(() => {
        built.commitShadow(knownIds, lastPersistedRows, lastPersistedMeta);
        syncDocDetailWorkspacesFromShadow();
        for (const key of built.dropKeys) clearSnapshotDrops(key);
        if (fullWrite) {
          const latest = deps.cursorState?.();
          if (
            canBackCursor(latest) &&
            latest.state.syncMeta === fullWrite.state.syncMeta &&
            backingVersion === cursorVersion &&
            sameEpoch(connection.activeEpoch(), epoch)
          )
            cursorFile = epoch;
          else if (canBackCursor(latest)) scheduleFlush();
        }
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
        } else handleWorkerError(epoch, error);
        if (
          connection.snapshot().kind !== "rotating" &&
          connection.snapshot().kind !== "quiesced"
        )
          cursorFile = null;
      })
      .finally(() => {
        activeFlushBatch = null;
        const hasMore = Boolean(buffer.current(principal));
        dispatchClient({ type: "flush-done", hasMoreBuffered: hasMore });
        if (
          hasMore &&
          !isClientClosed(clientState) &&
          !isClientMemoryFallback(clientState)
        )
          scheduleFlush();
      });
  };
  const flushBatchNow = (closingEpoch?: CacheEpoch): Promise<void> => {
    if (activeWrite) return activeWrite.then(() => flushBatchNow(closingEpoch));
    const reservation = Promise.resolve()
      .then(() => performFlush(closingEpoch))
      .finally(() => {
        if (activeWrite === reservation) activeWrite = null;
      });
    activeWrite = reservation;
    trackWrite(reservation);
    return reservation;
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
    warmSpare: deps.warmSpare,
    canPrepareEmpty: () =>
      !isClientHydrating(clientState) && deps.cursorState?.().host === true,
    directories: opfsSupported()
      ? (deps.directories ?? browserEpochDirectories())
      : null,
    onPurgeStart: resetCapture.start,
    prepareReset: resetCapture.prepare,
    onOwnerResolved: journal.sweepPendingInput,
    onPurgeCommitted: ({ kind }) => {
      if (kind !== "reset") journal.sweepPendingInput?.();
    },
    onStateChange(state) {
      journal.setRetryEligible?.(
        state.kind === "ready" ||
          (state.kind === "memoryOnly" &&
            Boolean(state.attachedAccount?.principal) &&
            state.attachedAccount?.principal === auth.current()),
      );
      deps.onConnectionState?.(state);
      if (state.kind === "ready" && deps.cursorState) scheduleFlush();
      if (state.kind === "signedOut") journal.sweepPendingInput?.();
      connectionChanged.resolve();
      connectionChanged = Promise.withResolvers<void>();
      if (state.kind === "memoryOnly") {
        if (state.attachedAccount) void journal.retryWrites?.();
        if (isClientMemoryFallback(clientState)) return;
        dispatchClient({ type: "enter-memory-fallback", reason: state.reason });
        onFallbackToMemory?.(state.reason);
        const replay = (batch: PendingWriteBatch) =>
          buffer.replay(batch, auth.current(), memory.replayBatch);
        if (activeFlushBatch) replay(activeFlushBatch);
        const buffered = buffer.take();
        if (buffered) replay(buffered);
        const scope = buffer.scope();
        resetCapture.reseed(
          () => buffer.scope() === scope && isClientMemoryFallback(clientState),
        );
      } else if (isClientMemoryFallback(clientState)) {
        dispatchClient({ type: "recover-sqlite" });
      }
    },
    onAccountClear(keepDispatch) {
      void journal.retryWrites?.();
      cursorSource = "none";
      purgeCount++;
      clearPendingBatch();
      buffer.purge();
      resetShadowState();
      cursorFile = null;
      void memory.purgeLocalCache();
      deps.onAccountClear?.(keepDispatch);
    },
    onAttachment(change, epoch) {
      resetCapture.clear();
      void journal.retryWrites?.();
      resetShadowState();
      if (change === "copied" && cursorFile?.copyLineage === epoch.copyLineage)
        cursorFile = epoch;
      else if (change !== "same") cursorFile = null;
      if (change === "refill") deps.onGenerationRotated?.(epoch);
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
  let unbindWindowFlush: (() => void) | undefined;
  const bindWindow = () => {
    if (!unbindWindowFlush && typeof window !== "undefined")
      unbindWindowFlush = bindCacheLifecycle(connection, cacheAuth);
  };
  if (!deps.warmSpare) bindWindow();
  const inactive = () =>
    isClientClosed(clientState) || connection.snapshot().kind === "warmSpare";
  return {
    enqueueDispatch(entry) {
      if (inactive()) return;
      void connection.ensureActiveEpoch();
      return journal.enqueueDispatch(entry);
    },
    removeDispatch: journal.removeDispatch,
    loadOutbox: () =>
      inactive()
        ? Promise.resolve([])
        : connection
            .ensureActiveEpoch()
            .then(journal.retryWrites)
            .then(journal.loadOutbox),
    outboxAccountId: journal.outboxAccountId,
    persistPendingMessageChanges: journal.persistPendingMessageChanges,
    setHydrating(value) {
      dispatchClient({ type: "set-hydrating", value });
      setPersistenceHydrating(value);
      memory.setHydrating(value);
      if (!value && deps.cursorState) scheduleFlush();
    },
    async loadCache(keys, context = {}) {
      if (inactive()) return null;
      const principal = await auth.resolve();
      const authEpoch = auth.epoch();
      if (!stillCurrent(authEpoch, principal)) return null;
      const epoch = isClientMemoryFallback(clientState)
        ? null
        : await connection.ensureActiveEpoch();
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
        await journal.loadJournalKeys(keys, context, null);
        return null;
      }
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
          if (
            cursorSource === "none" &&
            readsSyncCursor(keys) &&
            sameEpoch(connection.activeEpoch(), sent)
          ) {
            cursorSource = "file";
            cursorFile = sent;
          }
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
          if (inactive() || auth.current() !== principal) break;
          if (attempt === 0)
            target = rotatedEpochToRetry(
              cursorFile,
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
    loadPaintCache: () => Promise.resolve(null),
    writePatches(patches, state: Record<string, any>) {
      if (inactive() || isClientHydrating(clientState)) return;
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
      const batch = buffer.ensure(principal);
      stagePatches(batch, patches, state, evictions);
      if (isClientMemoryFallback(clientState)) {
        buffer.take();
        memory.replayBatch(batch);
        return pendingWrite;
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
    async deleteConversationMessages(ids) {
      const principal = auth.current();
      if (inactive() || !principal || !ids.length) return;
      if (isClientMemoryFallback(clientState))
        return memory.deleteConversationMessages(ids);
      buffer.deleteConversationMessages(principal, ids, auth.epoch());
      scheduleFlush();
      await flushBatchNow();
    },
    async loadConversationMessages(conversationId) {
      if (inactive()) return null;
      const principal = await auth.resolve();
      const authEpoch = auth.epoch();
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
      if (buffered?.messages || buffered?.deleteAtAuthEpoch === authEpoch) {
        if (!buffered.messages && !buffered.userMessages) return null;
        const messages = buffered.messages?.rows ?? [];
        return {
          messages: [...messages],
          pagination: buffered.messages?.pagination,
          latestTimestamp: computeLatestTimestamp(messages),
          userMessages: buffered.userMessages
            ? [...buffered.userMessages]
            : undefined,
        } satisfies CachedConversation;
      }
      const epoch = await connection.ensureActiveEpoch();
      if (!epoch && isClientMemoryFallback(clientState)) {
        const result = await memory.loadConversationMessages(conversationId);
        return stillCurrent(authEpoch, principal) ? result : null;
      }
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
      if (inactive() || isClientHydrating(clientState)) return;
      const principal = auth.current();
      if (principal === null) return;
      if (isClientMemoryFallback(clientState)) {
        memory.writeConversationMessages(conversationId, messages, pagination);
        return;
      }
      const batch = buffer.ensure(principal);
      const prev = batch.conversations.get(conversationId);
      batch.conversations.set(conversationId, {
        ...prev,
        messages: { rows: messages, pagination },
      });
      scheduleFlush();
    },
    writeConversationUserMessages(conversationId, messages) {
      if (inactive() || isClientHydrating(clientState)) return;
      const principal = auth.current();
      if (principal === null) return;
      if (isClientMemoryFallback(clientState)) {
        memory.writeConversationUserMessages(conversationId, messages);
        return;
      }
      const batch = buffer.ensure(principal);
      const prev = batch.conversations.get(conversationId);
      batch.conversations.set(conversationId, {
        ...prev,
        userMessages: messages,
      });
      scheduleFlush();
    },
    deleteInvalidatedDocDetails: (ids, current, archive) =>
      deleteInvalidatedDetails(ids, current, archive, {
        auth,
        buffer,
        connection,
        journal,
        memory,
        requests,
        closed: () => inactive(),
        inMemory: () => isClientMemoryFallback(clientState),
        purgeCount: () => purgeCount,
        activeWrite: () => activeWrite,
        reserve(slot) {
          activeWrite = slot;
          trackWrite(slot);
        },
        release(slot) {
          if (activeWrite === slot) activeWrite = null;
        },
        waitForChange: () => connectionChanged.promise,
        onFailure(epoch, owner, error) {
          if (error.code === "closed" || error.code === "timeout")
            rotateAfterLostWrite(epoch, owner);
          else handleWorkerError(epoch, error);
        },
        onDeleted(id) {
          knownIds.get("docDetails")?.delete(id);
          lastPersistedRows.get("docDetails")?.delete(id);
          docDetailWorkspaces.delete(id);
        },
      }),
    async readCachedDocDetails() {
      if (inactive()) return [];
      const principal = await auth.resolve();
      const authEpoch = auth.epoch();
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
      if (!epoch && isClientMemoryFallback(clientState)) {
        const refs = (await memory.readCachedDocDetails?.()) ?? [];
        return stillCurrent(authEpoch, principal) ? refs : [];
      }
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
      if (inactive()) return undefined;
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
      if (closeDrain || inactive()) return;
      recordCacheEvent("purge", {
        engine: isClientMemoryFallback(clientState)
          ? "memory"
          : "sqlite-worker",
        reason: options?.reason ?? "unspecified",
        keepPendingInputFor: options?.keepPendingInputFor ?? null,
        ...options?.detail,
      });
      const principal = auth.current();
      await connection.purge({
        kind:
          options?.reason === "sign-out" || principal === null
            ? "signOut"
            : options?.reason === "left-account"
              ? "switch"
              : "reset",
        principal,
      });
    },
    adoptCursor(source) {
      cursorSource = source;
      if (source === "replica") cursorFile = null;
      cursorVersion++;
      if (deps.cursorState) scheduleFlush();
    },
    backCursor: () => scheduleFlush(),
    claim: () => {
      bindWindow();
      connection.claim();
    },
    close() {
      if (closeDrain || isClientClosed(clientState)) return closeDrain;
      unbindWindowFlush?.();
      closeDrain = connection.close();
      const clear = () => {
        dispatchClient({ type: "close" });
        clearPendingBatch();
        resetShadowState();
        cursorFile = null;
      };
      if (closeDrain) return (closeDrain = closeDrain.finally(clear));
      clear();
    },
    currentEpoch: connection.currentEpoch,
    holdsLock: connection.holdsLock,
    isMemoryFallback: () => isClientMemoryFallback(clientState),
  };
}
