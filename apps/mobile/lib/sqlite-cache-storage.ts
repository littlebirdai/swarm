import type { OutboxEntry } from "@platform/engine";
import {
  transactAfterCommit,
  type SqliteDriver,
} from "@platform/engine/sqlite";
import {
  collectionStorage,
  type CollectionRules,
} from "@codecast/persistence/sqlite/collections";
import { messageStorage } from "@codecast/persistence/sqlite/messages";
import { clearCacheTables } from "@codecast/persistence/sqlite/schema";
import {
  cacheOwnershipVerdict,
  type CacheTokenState,
} from "@codecast/persistence/cache-ownership-rule";
import { isDetailPinned } from "@codecast/inbox/detail-rows";
import { CACHE_SCHEMA_VERSION } from "@codecast/client-store/cache-schema-version";
import {
  COLLECTION_RETENTION,
  expireExcludeTombstones,
} from "@codecast/client-store/cache-retention";
import {
  META_STORE_KEYS,
  WEB_COLLECTION_KEYS,
  collectionRowHydrator,
  collectionRowValidator,
} from "@codecast/client-store/client-sync-registry";
import { removedRowsWindowId } from "@codecast/client-store/removed-rows";
import { setHydrating as setStoreHydrating } from "@codecast/client-store/persistence/hydration";
import { patchesOutsideScopeRows } from "@codecast/client-store/scope-write-context";
import {
  decodeScopeRecords,
  ensureScopeFence,
  mergeScopeRecords,
  scopeCursorPrefix,
  scopeDeferralsKey,
  scopeTombstoneKey,
  ScopeCommitFailure,
  type ScopeDeferral,
  type ScopeRecords,
  type ScopeTombstone,
} from "@codecast/client-store/scope-commit";
import {
  scopeRemovalCollections,
  splitDiskScopeRemovals,
} from "@codecast/client-store/scope-removals";
import {
  PENDING_JOURNAL_PREFIX,
  applyPendingMessageWrite,
  importLegacyQueuedMessages,
  pendingMessageWrites,
  pendingMessagesFromRecords,
  queuedMessagesFromPending,
  readPendingMessageJournal,
  retireStalePendingRecords,
  type PendingJournalStorage,
  type PendingMessageRecord,
  type PendingMessages,
} from "@codecast/client-store/pending-message-journal";
import type {
  CacheStorage,
  ScopeStorage,
} from "@codecast/client-store/persistence/cache-storage";
import type { ScopeReplicaDisk } from "@codecast/client-store/scope-replica-hydrate";
import type { PersistenceAccount } from "@codecast/client-store/store-persistence";
import { DURABLE_META_TABLE_SQL, prepareMobileCache } from "./sqlite-cache";
import { createSqliteOutbox, type SqliteOutbox } from "./sqlite-outbox";
import { scheduledEvictions as createScheduledEvictions } from "./scheduled-evictions";

type Patch = Parameters<CacheStorage["writePatches"]>[0][number];

export type CachePrincipal = {
  principal: string | null;
  tokenState: CacheTokenState;
};

export type CachePrincipalSource = () => CachePrincipal;

export const PENDING_INPUT_PREFIX = "pendingInput:v1:";
export const CACHE_VERSION_KEY = "cacheSchemaVersion";
const SPLIT_COLLECTION_PREFIX = "split:v1:";
const WRITE_DELAY_MS = 250;
const OWNER_META_KEYS = ["currentUser", "cacheOwner"] as const;

export const MOBILE_META_KEYS: ReadonlySet<string> = new Set(
  META_STORE_KEYS.filter((key) => !WEB_COLLECTION_KEYS.has(key)),
);

export const mobileCollectionRules: CollectionRules = {
  collectionKeys: WEB_COLLECTION_KEYS,
  metaKeys: MOBILE_META_KEYS,
  retention: COLLECTION_RETENTION,
  rowValidator: collectionRowValidator,
  rowHydrator: collectionRowHydrator,
  isDetailPinned,
};

export type SplitRow = { id: string; hash: string; row: unknown };

export type SqliteCacheStorageOptions = {
  principalSource(): CachePrincipalSource | null;
  writeDelayMs?: number;
};

export type MobileCacheStore = {
  cacheStorage: CacheStorage;
  account: PersistenceAccount;
  loadScopeRecords(fence: () => boolean): Promise<ScopeRecords>;
  loadScopeReplica(fence: () => boolean): Promise<ScopeReplicaDisk>;
  loadOutboxStrict(): Promise<OutboxEntry[]>;
  loadSplitRows(name: string): Promise<SplitRow[]>;
  persistSplitRows(
    name: string,
    upserts: SplitRow[],
    removes: readonly string[],
  ): void;
  principalChanged(): void;
  flushNow(): void;
};

type ScheduledConversation = { messages: unknown[]; pagination: unknown };

export function createSqliteCacheStorage(
  db: SqliteDriver,
  options: SqliteCacheStorageOptions,
): MobileCacheStore {
  prepareMobileCache(db);
  db.exec(DURABLE_META_TABLE_SQL);
  const collections = collectionStorage(db, mobileCollectionRules);
  const messages = messageStorage(db);
  const durable = {
    read: db.prepare<{ value: string }>(
      "SELECT value FROM durable_meta WHERE key = ?",
    ),
    put: db.prepare(`
      INSERT INTO durable_meta (key, value) VALUES (?, ?)
      ON CONFLICT (key) DO UPDATE SET value = excluded.value
    `),
    remove: db.prepare("DELETE FROM durable_meta WHERE key = ?"),
    keys: db.prepare<{ key: string }>(
      "SELECT key FROM durable_meta WHERE substr(key, 1, ?) = ? ORDER BY key",
    ),
  };
  const anyCacheRow = db.prepare<{ hit: number }>(`
    SELECT 1 AS hit FROM collection_rows
    UNION ALL SELECT 1 FROM conversation_meta
    UNION ALL SELECT 1 FROM message_rows
    UNION ALL SELECT 1 FROM meta WHERE key <> '${CACHE_VERSION_KEY}'
    LIMIT 1
  `);
  const outboxes = new Map<string, SqliteOutbox>();
  const writeDelayMs = options.writeDelayMs ?? WRITE_DELAY_MS;

  let hydrating = false;
  let servedTo: string | null = null;
  let scheduledPatches: Patch[] = [];
  let scheduledState: Record<string, any> | null = null;
  const scheduledEvictions = createScheduledEvictions();
  const scheduledConversations = new Map<string, ScheduledConversation>();
  const scheduledUserMessages = new Map<string, unknown[]>();
  let timer: ReturnType<typeof setTimeout> | null = null;

  function durableKeys(prefix: string): string[] {
    return durable.keys.all(prefix.length, prefix).map(({ key }) => key);
  }

  function readDurable(key: string): string | null {
    return durable.read.get(key)?.value ?? null;
  }

  const journalStorage: PendingJournalStorage = {
    getItem: readDurable,
    setItem: (key, value) => {
      durable.put.run(key, value);
    },
    removeItem: (key) => {
      durable.remove.run(key);
    },
    getAllKeys: () => durableKeys(PENDING_JOURNAL_PREFIX),
    key: (index) => durableKeys(PENDING_JOURNAL_PREFIX)[index] ?? null,
    get length() {
      return durableKeys(PENDING_JOURNAL_PREFIX).length;
    },
  };

  function ensureSchemaVersion() {
    const version = String(CACHE_SCHEMA_VERSION);
    if (String(collections.getMeta(CACHE_VERSION_KEY)) === version) return;
    db.transaction(() => {
      const kept = OWNER_META_KEYS.map(
        (key) => [key, collections.getMeta(key)] as const,
      );
      clearCacheTables(db);
      for (const [key, value] of kept)
        if (value !== undefined) collections.setMeta(key, value);
      collections.setMeta(CACHE_VERSION_KEY, version);
    })();
    collections.resetRetention();
    messages.resetRetention();
  }

  function readPrincipal(): CachePrincipal | null {
    const source = options.principalSource();
    if (!source) return null;
    try {
      return source();
    } catch {
      return { principal: null, tokenState: "unreadable" };
    }
  }

  function outboxAccountId(): string | null {
    return readPrincipal()?.principal ?? null;
  }

  function diskOwner(): string | null {
    const id = (collections.getMeta("currentUser") as { _id?: unknown })?._id;
    return typeof id === "string" ? id : null;
  }

  function hasForeignRows(principal: string | null): boolean {
    if (anyCacheRow.get()) return true;
    const keep = principal ? `${PENDING_INPUT_PREFIX}${principal}:` : null;
    return durableKeys(PENDING_INPUT_PREFIX).some(
      (key) => !keep || !key.startsWith(keep),
    );
  }

  function clearScheduled() {
    if (timer) clearTimeout(timer);
    timer = null;
    scheduledPatches = [];
    scheduledState = null;
    scheduledEvictions.clear();
    scheduledConversations.clear();
    scheduledUserMessages.clear();
  }

  function flushPendingJournal(ownerFilter?: (owner: string) => boolean) {
    for (const batch of readPendingMessageJournal(journalStorage)) {
      if (ownerFilter && !ownerFilter(batch.ownerId)) continue;
      db.transaction(() => {
        for (const write of batch.writes) {
          const key = `${PENDING_INPUT_PREFIX}${batch.ownerId}:${write.id}`;
          const raw = readDurable(key);
          durable.put.run(
            key,
            JSON.stringify(
              applyPendingMessageWrite(
                raw ? JSON.parse(raw) : undefined,
                write,
              ),
            ),
          );
        }
        durable.remove.run(batch.key);
      })();
    }
  }

  function purgeNow(keep: string | null) {
    servedTo = null;
    clearScheduled();
    flushPendingJournal((owner) => owner === keep);
    const keepPrefix = keep ? `${PENDING_INPUT_PREFIX}${keep}:` : null;
    db.transaction(() => {
      clearCacheTables(db);
      collections.setMeta(CACHE_VERSION_KEY, String(CACHE_SCHEMA_VERSION));
      for (const key of durableKeys(PENDING_INPUT_PREFIX))
        if (!keepPrefix || !key.startsWith(keepPrefix)) durable.remove.run(key);
      for (const batch of readPendingMessageJournal(journalStorage))
        if (batch.ownerId !== keep) durable.remove.run(batch.key);
    })();
    collections.resetRetention();
    messages.resetRetention();
  }

  function cacheAccess(): { serve: boolean; principal: string | null } {
    if (servedTo !== null) return { serve: true, principal: servedTo };
    const read = readPrincipal();
    if (!read) return { serve: true, principal: null };
    flushNow();
    const verdict = cacheOwnershipVerdict({
      principal: read.principal,
      owner: diskOwner(),
      tokenState: read.tokenState,
    });
    if (verdict === "serve") {
      servedTo = read.principal;
      return { serve: true, principal: read.principal };
    }
    if (verdict === "withhold") {
      console.warn(
        `[cache] the stored token is ${read.tokenState}; keeping the cache as it is`,
      );
      return { serve: false, principal: null };
    }
    if (hasForeignRows(read.principal)) purgeNow(read.principal);
    return { serve: false, principal: read.principal };
  }

  function schedule() {
    if (timer || writeDelayMs < 0) return;
    timer = setTimeout(() => {
      timer = null;
      try {
        flushNow();
      } catch (error) {
        console.warn("[sqlite] a cache write failed", error);
      }
    }, writeDelayMs);
  }

  function flushNow() {
    if (timer) clearTimeout(timer);
    timer = null;
    const patches = scheduledPatches;
    const state = scheduledState;
    const evictions = scheduledEvictions.take();
    const conversations = [...scheduledConversations];
    const userMessages = [...scheduledUserMessages];
    if (!patches.length && !conversations.length && !userMessages.length)
      return;
    scheduledPatches = [];
    scheduledState = null;
    scheduledConversations.clear();
    scheduledUserMessages.clear();
    transactAfterCommit(db, (afterCommit) => {
      if (patches.length && state) {
        collections.write(patches, state, afterCommit, {
          removedRowsWindow: removedRowsWindowId(),
          evictions,
        });
        if (patches.some(({ path }) => path[0] === "pending"))
          collections.setMeta("pending", state.pending);
      }
      for (const [id, { messages: rows, pagination }] of conversations)
        messages.write(id, rows, pagination);
      if (conversations.length) messages.retain(afterCommit);
      for (const [id, rows] of userMessages)
        messages.writeUserMessages(id, rows);
    });
  }

  function writePatches(patches: Patch[], state: object) {
    if (hydrating) return;
    const kept = patchesOutsideScopeRows(patches).filter(
      ({ path }) =>
        path.length > 0 &&
        path[0] !== "pendingMessages" &&
        path[0] !== "queuedMessages",
    );
    if (!kept.length) return;
    scheduledEvictions.note(kept, state as Record<string, any>);
    scheduledPatches.push(...kept);
    scheduledState = state as Record<string, any>;
    schedule();
  }

  function pendingRecords(ownerId: string): PendingMessageRecord[] {
    const prefix = `${PENDING_INPUT_PREFIX}${ownerId}:`;
    const records: PendingMessageRecord[] = [];
    for (const key of durableKeys(prefix)) {
      try {
        records.push(JSON.parse(readDurable(key) ?? "null"));
      } catch {}
    }
    return records.filter(Boolean);
  }

  function importLegacyPending(ownerId: string) {
    const prefix = `${PENDING_INPUT_PREFIX}${ownerId}:`;
    if (diskOwner() !== ownerId) return;
    const legacy = collections.getMeta("pendingMessages") as
      | PendingMessages
      | undefined;
    const queued = collections.getMeta("queuedMessages");
    if (legacy === undefined && queued === undefined) return;
    db.transaction(() => {
      if (legacy) {
        for (const write of pendingMessageWrites({}, legacy)) {
          if (readDurable(prefix + write.id) !== null) continue;
          durable.put.run(
            prefix + write.id,
            JSON.stringify(applyPendingMessageWrite(undefined, write)),
          );
        }
        collections.setMeta("pendingMessages", undefined);
      }
      if (queued) {
        for (const write of pendingMessageWrites(
          {},
          importLegacyQueuedMessages(queued as never),
        ))
          durable.put.run(
            prefix + write.id,
            JSON.stringify(applyPendingMessageWrite(undefined, write)),
          );
        collections.setMeta("queuedMessages", undefined);
      }
    })();
  }

  function loadPendingInput(ownerId: string): PendingMessages {
    flushPendingJournal((owner) => owner === ownerId);
    importLegacyPending(ownerId);
    const prefix = `${PENDING_INPUT_PREFIX}${ownerId}:`;
    const { kept, retired } = retireStalePendingRecords(
      pendingRecords(ownerId),
      Date.now(),
    );
    if (retired.length)
      db.transaction(() => {
        for (const row of retired)
          durable.put.run(prefix + row.id, JSON.stringify(row));
      })();
    return pendingMessagesFromRecords(kept);
  }

  function persistPendingMessageChanges(
    before: PendingMessages,
    after: PendingMessages,
    ownerId?: string,
  ) {
    if (before === after) return;
    const writes = pendingMessageWrites(before, after);
    if (!writes.length) return;
    if (!ownerId)
      throw new Error(
        "Sign in before sending a message so it can be saved safely.",
      );
    const prefix = `${PENDING_INPUT_PREFIX}${ownerId}:`;
    db.transaction(() => {
      for (const write of writes) {
        const raw = readDurable(prefix + write.id);
        durable.put.run(
          prefix + write.id,
          JSON.stringify(
            applyPendingMessageWrite(raw ? JSON.parse(raw) : undefined, write),
          ),
        );
      }
    })();
  }

  function loadCollections(
    keys: readonly string[] | undefined,
    context: Record<string, any>,
  ): Record<string, any> {
    const pending =
      (collections.getMeta("pending") as Record<string, any> | undefined) ??
      undefined;
    const loaded = transactAfterCommit(db, (afterCommit) =>
      collections.load(
        keys,
        {
          ...context,
          pending: pending ?? {},
          removedRowsWindow: removedRowsWindowId(),
        },
        afterCommit,
      ),
    );
    const result: Record<string, any> = { ...(loaded ?? {}) };
    if (pending && (!keys || keys.includes("pending")))
      result.pending = expireExcludeTombstones(pending, Date.now());
    return result;
  }

  async function loadCache(
    keys?: readonly string[],
    context: Record<string, any> = {},
  ): Promise<Record<string, any> | null> {
    try {
      flushNow();
      const access = cacheAccess();
      const wantsPending =
        !keys ||
        keys.includes("pendingMessages") ||
        keys.includes("queuedMessages");
      if (!access.serve) {
        const principal = access.principal;
        const claimed = context.currentUser?._id;
        if (
          !principal ||
          !wantsPending ||
          (claimed !== undefined && claimed !== principal)
        )
          return null;
        const pendingMessages = loadPendingInput(principal);
        if (Object.keys(pendingMessages).length === 0) return null;
        return {
          pendingMessages,
          queuedMessages: queuedMessagesFromPending(pendingMessages),
        };
      }
      const result = loadCollections(keys, context);
      if (wantsPending) {
        const ownerId =
          context.currentUser?._id ?? result.currentUser?._id ?? diskOwner();
        if (ownerId) {
          result.pendingMessages = loadPendingInput(ownerId);
          result.queuedMessages = queuedMessagesFromPending(
            result.pendingMessages,
          );
        }
      }
      return Object.keys(result).length ? result : null;
    } catch (error) {
      console.warn("[sqlite] the cache could not be read", error);
      return null;
    }
  }

  function loadPaintCacheSync(): Record<string, any> | null {
    try {
      if (!cacheAccess().serve) return null;
      flushNow();
      const meta = (key: string) => collections.getMeta(key) as any;
      const liveInboxIdList = meta("liveInboxIdList");
      const lastFocusedConversationId = meta("lastFocusedConversationId");
      const teamInboxIdSnapshot = meta("teamInboxIdSnapshot");
      const ids = new Set<string>();
      if (Array.isArray(liveInboxIdList))
        for (const id of liveInboxIdList)
          if (typeof id === "string") ids.add(id);
      if (typeof lastFocusedConversationId === "string")
        ids.add(lastFocusedConversationId);
      if (Array.isArray(teamInboxIdSnapshot?.ids))
        for (const id of teamInboxIdSnapshot.ids)
          if (typeof id === "string") ids.add(id);
      const paintKeys = [
        "clientState",
        "pending",
        "collapsedSections",
        "liveInboxIdList",
        "lastFocusedConversationId",
        "teamInboxIdSnapshot",
      ];
      if (ids.size === 0) {
        const loaded = loadCollections(["sessions", ...paintKeys], {});
        return Object.keys(loaded).length ? loaded : null;
      }
      const result = loadCollections(paintKeys, {});
      const sessions: Record<string, any> = {};
      for (const id of ids) {
        try {
          const row = collections.rows.get("sessions", id);
          if (row?._id === id) sessions[id] = row;
        } catch {}
      }
      if (Object.keys(sessions).length) result.sessions = sessions;
      return Object.keys(result).length ? result : null;
    } catch {
      return null;
    }
  }

  function outboxFor(accountId: string): SqliteOutbox {
    let outbox = outboxes.get(accountId);
    if (!outbox)
      outboxes.set(accountId, (outbox = createSqliteOutbox(db, accountId)));
    return outbox;
  }

  function enqueueDispatch(entry: OutboxEntry) {
    const configured = options.principalSource() !== null;
    const accountId = entry.accountId ?? (configured ? null : diskOwner());
    if (!accountId || (configured && accountId !== outboxAccountId())) return;
    outboxFor(accountId).enqueue({ ...entry, accountId });
  }

  function removeDispatch(id: string, accountId?: string) {
    const owner = accountId ?? outboxAccountId() ?? diskOwner();
    if (owner) outboxFor(owner).remove(id);
  }

  async function loadOutboxStrict(): Promise<OutboxEntry[]> {
    const configured = options.principalSource() !== null;
    const accountId = configured ? outboxAccountId() : diskOwner();
    if (!accountId) {
      if (configured) throw new Error("Outbox owner unavailable");
      return [];
    }
    return outboxFor(accountId).load();
  }

  async function loadOutbox(): Promise<OutboxEntry[]> {
    try {
      return await loadOutboxStrict();
    } catch {
      return [];
    }
  }

  async function loadScopeRecords(fence: () => boolean): Promise<ScopeRecords> {
    ensureScopeFence(fence);
    if (!cacheAccess().serve) throw new Error("Cache owner unavailable");
    flushNow();
    collections.scopeMeta.deleteTeamCursors();
    return decodeScopeRecords(collections.scopeMeta.entries());
  }

  async function loadScopeReplica(
    fence: () => boolean,
  ): Promise<ScopeReplicaDisk> {
    return { records: await loadScopeRecords(fence), rows: {} };
  }

  const commitScope: ScopeStorage["commit"] = async (
    commit,
    fence,
    rowKeys,
    memoryProtected,
  ) => {
    const owner = outboxAccountId();
    const current = () => fence() && owner === outboxAccountId();
    ensureScopeFence(current);
    const stored = await loadOutboxStrict();
    ensureScopeFence(current);
    flushNow();
    const protectedRows = new Set(memoryProtected());
    for (const entry of stored)
      if (entry.accountId === owner || entry.accountId === undefined)
        for (const key of rowKeys(entry)) protectedRows.add(key);
    return db.transaction(() => {
      ensureScopeFence(current);
      const disk = Object.fromEntries(
        (commit.claims ? scopeRemovalCollections : []).map((collection) => [
          collection,
          Object.fromEntries(
            collections.rows.all(collection).map(({ id, row }) => [id, row]),
          ),
        ]),
      );
      const result = splitDiskScopeRemovals(commit, disk, protectedRows);
      for (const { collection, id, row } of result.rows) {
        if (!WEB_COLLECTION_KEYS.has(collection))
          throw new ScopeCommitFailure("storage");
        if (row) collections.rows.put(collection, id, row);
        else collections.rows.delete(collection, id);
      }
      if (commit.mode === "revoked")
        collections.scopeMeta.deleteRemovedRows(commit.scope);
      if (Object.keys(result.deferrals).length)
        collections.setMeta(
          scopeDeferralsKey,
          mergeScopeRecords(
            collections.getMeta(scopeDeferralsKey) as
              | Record<string, ScopeDeferral>
              | undefined,
            result.deferrals,
          ),
        );
      if (commit.tombstone !== undefined)
        collections.setMeta(
          scopeTombstoneKey,
          mergeScopeRecords(
            collections.getMeta(scopeTombstoneKey) as
              | Record<string, ScopeTombstone>
              | undefined,
            { [commit.scope]: commit.tombstone },
          ),
        );
      if (commit.cursor !== undefined)
        collections.setMeta(
          scopeCursorPrefix + commit.scope,
          commit.cursor ?? undefined,
        );
      return result;
    })();
  };

  let accountPrincipal: string | null = null;
  let accountEpoch = 0;
  const account: PersistenceAccount = {
    current() {
      const principal = outboxAccountId();
      if (accountPrincipal !== principal) {
        accountPrincipal = principal;
        accountEpoch++;
      }
      return principal;
    },
    epoch() {
      account.current();
      return accountEpoch;
    },
  };

  async function loadSplitRows(name: string): Promise<SplitRow[]> {
    try {
      if (!cacheAccess().serve) return [];
      flushNow();
      return collections.rows
        .all(SPLIT_COLLECTION_PREFIX + name)
        .flatMap(({ id, row }) =>
          typeof row?.hash === "string"
            ? [{ id, hash: row.hash, row: row.row }]
            : [],
        );
    } catch {
      return [];
    }
  }

  function persistSplitRows(
    name: string,
    upserts: SplitRow[],
    removes: readonly string[],
  ) {
    const collection = SPLIT_COLLECTION_PREFIX + name;
    try {
      db.transaction(() => {
        for (const { id, hash, row } of upserts)
          collections.rows.put(collection, id, { _id: id, hash, row });
        for (const id of removes) collections.rows.delete(collection, id);
      })();
    } catch (error) {
      console.warn("[sqlite] split rows could not be saved", error);
    }
  }

  ensureSchemaVersion();

  const cacheStorage: CacheStorage = {
    loadOutboxStrict,
    scopeStorage: {
      loadRecords: loadScopeRecords,
      loadReplica: loadScopeReplica,
      commit: commitScope,
    },
    loadCache,
    loadPaintCache: async () => loadPaintCacheSync(),
    loadPaintCacheSync,
    setHydrating(value) {
      hydrating = value;
      setStoreHydrating(value);
    },
    writePatches,
    flushPersistence: async () => flushNow(),
    async deleteConversationMessages(ids) {
      for (const id of ids) {
        scheduledConversations.delete(id);
        scheduledUserMessages.delete(id);
      }
      transactAfterCommit(db, () => messages.delete(ids));
    },
    async loadConversationMessages(id) {
      try {
        if (!cacheAccess().serve) return null;
        flushNow();
        return messages.load(id);
      } catch {
        return null;
      }
    },
    writeConversationMessages(id, rows, pagination) {
      if (hydrating) return;
      scheduledConversations.set(id, { messages: rows, pagination });
      schedule();
    },
    writeConversationUserMessages(id, rows) {
      if (hydrating) return;
      scheduledUserMessages.set(id, rows);
      schedule();
    },
    enqueueDispatch,
    removeDispatch,
    loadOutbox,
    outboxAccountId,
    persistPendingMessageChanges,
    async purgeLocalCache(opts) {
      purgeNow(opts?.keepPendingInputFor ?? null);
    },
  };

  return {
    cacheStorage,
    account,
    loadScopeRecords,
    loadScopeReplica,
    loadOutboxStrict,
    loadSplitRows,
    persistSplitRows,
    principalChanged() {
      servedTo = null;
    },
    flushNow,
  };
}
