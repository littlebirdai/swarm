import {
  ensureScopeFence,
  ScopeCommitFailure,
  type ScopeDiskCommit,
  type splitProtectedRemovals,
} from "../../scope-commit";
import type { AuthPrincipalTracker } from "@platform/auth/web";
import { recordCacheEvent } from "../../cache-events";
import type { CacheStorage } from "../storage";
import { collectionStorage } from "./collections";
import { messageStorage } from "./messages";
import type { CachedDocDetailRef, SqliteFlushBatchPayload } from "./protocol";
import { openSchema, type AfterCommit, type SqliteDriver } from "./schema";

export type SqliteCacheStorage = Omit<
  CacheStorage,
  | "enqueueDispatch"
  | "removeDispatch"
  | "loadOutbox"
  | "outboxAccountId"
  | "persistPendingMessageChanges"
  | "loadPaintCache"
  | "loadPaintCacheSync"
> & {
  loadScopeRecords(
    generationId: string,
  ): Promise<import("../../scope-commit").ScopeRecords | null>;
  writeScopeCommit(
    input: ScopeDiskCommit,
    generationId: string,
    protectedRows: ReadonlySet<string>,
    fence: () => boolean,
  ): ReturnType<typeof splitProtectedRemovals>;
  flushBatch(batch: SqliteFlushBatchPayload): void;
  readCachedDocDetails(): Promise<CachedDocDetailRef[]>;
  deleteInvalidatedDocDetails(
    ids: string[],
    current: () => boolean,
  ): Promise<string[]>;
};

export function createSqliteCache(
  db: SqliteDriver,
  auth: Pick<
    AuthPrincipalTracker,
    "current" | "resolve" | "tokenState" | "epoch"
  >,
  mode: "read-write" | "read-only" = "read-write",
  schemaVersion = 1,
): SqliteCacheStorage {
  const readOnly = mode === "read-only";
  openSchema(db, readOnly, schemaVersion);
  const collections = collectionStorage(db);
  const messages = messageStorage(db);
  const principal = auth.current();
  let generation = 0;
  let hydrating = false;
  let purging: Promise<void> | undefined;
  function clear() {
    db.exec(`
      DELETE FROM message_rows;
      DELETE FROM conversation_meta;
      DELETE FROM collection_rows;
      DELETE FROM meta;
    `);
    generation++;
    collections.resetRetention();
    messages.resetRetention();
  }
  function transact<Result>(
    body: (afterCommit: AfterCommit) => Result,
  ): Result {
    const committed: Array<() => void> = [];
    const result = db.transaction(() =>
      body((callback) => committed.push(callback)),
    )();
    for (const callback of committed) callback();
    return result;
  }
  async function read<Result>(
    load: (afterCommit: AfterCommit) => Result,
  ): Promise<Result | null> {
    if (purging || principal === null) return null;
    const before = generation;
    const authEpoch = auth.epoch();
    const resolved = await auth.resolve();
    const token = auth.tokenState();
    if (
      purging ||
      generation !== before ||
      auth.epoch() !== authEpoch ||
      resolved !== principal ||
      auth.current() !== principal ||
      token === "unreadable" ||
      token === "unparsable"
    )
      return null;
    return transact(load);
  }
  function write(
    scope: "collections" | "transcript" | "navigator",
    change: (afterCommit: AfterCommit) => void,
    stateOwner?: unknown,
  ) {
    if (
      readOnly ||
      hydrating ||
      purging ||
      principal === null ||
      auth.current() !== principal ||
      (stateOwner !== undefined && stateOwner !== principal)
    )
      return;
    try {
      transact((afterCommit) => {
        change(afterCommit);
        if (scope !== "collections") messages.retain(afterCommit);
      });
    } catch (error) {
      recordCacheEvent("write-failed", {
        engine: "sqlite",
        scope,
        error: String(error),
      });
      throw error;
    }
  }

  return {
    loadCache(keys, context = {}) {
      return read((afterCommit) =>
        collections.load(keys, context, readOnly ? undefined : afterCommit),
      );
    },
    loadScopeRecords(generationId) {
      return read(() => collections.loadScopeRecords(generationId, !readOnly));
    },
    writeScopeCommit(input, generationId, protectedRows, fence) {
      if (readOnly || hydrating || purging)
        throw new ScopeCommitFailure("storage");
      const current = () =>
        principal !== null && auth.current() === principal && fence();
      ensureScopeFence(current);
      return transact(() => {
        ensureScopeFence(current);
        const result = collections.writeScopeCommit(
          input,
          generationId,
          protectedRows,
        );
        ensureScopeFence(current);
        return result;
      });
    },
    setHydrating(value) {
      hydrating = value;
    },
    writePatches(patches, state) {
      const stateOwner = (state as { currentUser?: { _id?: string } })
        .currentUser?._id;
      write(
        "collections",
        (afterCommit) => collections.write(patches, state, afterCommit),
        stateOwner,
      );
    },
    flushPersistence: () => purging ?? Promise.resolve(),
    async deleteConversationMessages(ids) {
      return write("transcript", () => messages.delete(ids));
    },
    loadConversationMessages: (id) => read(() => messages.load(id)),
    writeConversationMessages(id, rows, pagination) {
      write("transcript", () => messages.write(id, rows, pagination));
    },
    writeConversationUserMessages(id, rows) {
      write("navigator", () => messages.writeUserMessages(id, rows));
    },
    flushBatch(batch) {
      const stateOwner = (
        batch.state as { currentUser?: { _id?: string } } | undefined
      )?.currentUser?._id;
      write(
        "collections",
        (afterCommit) => {
          const hasPatches = Boolean(batch.patches?.length && batch.state);
          if (hasPatches) {
            collections.write(batch.patches!, batch.state!, afterCommit, {
              evictions: batch.evictions,
              authorizedDeletes: batch.authorizedDeletes,
              removedRowsWindow: batch.removedRowsWindow,
              snapshotDrops: batch.snapshotDrops,
              deferSyncMeta: true,
            });
          }
          if (batch.conversations?.length) {
            for (const item of batch.conversations) {
              if (item.deleteFirst) messages.delete([item.conversationId]);
              if (item.messages) {
                messages.write(
                  item.conversationId,
                  item.messages.rows,
                  item.messages.pagination,
                );
              }
              if (item.userMessages) {
                messages.writeUserMessages(
                  item.conversationId,
                  item.userMessages,
                );
              }
            }
            messages.retain(afterCommit);
          }
          const wantsSyncMeta =
            hasPatches &&
            batch.patches!.some((p) => p.path[0] === "syncMeta") &&
            Object.hasOwn(batch.state!, "syncMeta");
          if (wantsSyncMeta)
            collections.setMeta("syncMeta", batch.state!.syncMeta);
        },
        stateOwner,
      );
    },
    deleteInvalidatedDocDetails(ids, current) {
      if (readOnly) return Promise.resolve([]);
      let deleted: string[] = [];
      write("collections", () => {
        const confirmed = ids.filter(current);
        deleted = collections.deleteDocDetails(confirmed);
      });
      return Promise.resolve(deleted);
    },
    readCachedDocDetails() {
      return read(() => collections.readDocDetailRefs()).then(
        (rows) => rows ?? [],
      );
    },
    async purgeLocalCache() {
      if (readOnly) return;
      purging ??= Promise.resolve()
        .then(() => {
          db.transaction(clear)();
        })
        .finally(() => {
          purging = undefined;
        });
      return purging;
    },
  };
}
