import {
  splitDiskScopeRemovals,
  scopeRemovalCollections,
} from "../../scope-removals";
import { stripScopeCursors } from "../sync-meta";
import {
  decodeScopeRecords,
  mergeScopeRecords,
  scopeCursorPrefix,
  scopeDeferralsKey,
  scopeTombstoneKey,
  ScopeCommitFailure,
  type ScopeCursor,
  type ScopeCommitResult,
  type ScopeDeferral,
  type ScopeDiskCommit,
  type ScopeTombstone,
} from "../../scope-commit";
import type { Patch } from "mutative";
import {
  COLLECTION_RETENTION,
  partitionDocDetailRetention,
  partitionSessionRetention,
  pendingDocDetailIds,
} from "../../cacheRetention";
import { isDetailPinned } from "../../../lib/detail-rows";
import {
  collectionRowHydrator,
  collectionRowValidator,
  WEB_COLLECTION_KEYS,
} from "../../clientSyncRegistry";
import {
  clearSnapshotDrops,
  authorizedDeletesFor,
  clearAuthorizedDeletes,
  deleteAllowed,
  hasSnapshotDrops,
  patchedIds,
} from "../../idb-collection-diff";
import { META_KEYS } from "../schema";
import type { CachedDocDetailRef } from "./protocol";
import { encode, type AfterCommit, type SqliteDriver } from "./schema";

const journalKeys = new Set(["pending", "pendingMessages", "queuedMessages"]);
const metaKeys = new Set([...META_KEYS].filter((key) => !journalKeys.has(key)));

type StoredRow = { id: string; value: string };

export function collectionStorage(db: SqliteDriver) {
  const conversationDrops = new Set<string>();
  const readMeta = db.prepare<{ value: string }>(
    "SELECT value FROM meta WHERE key = ?",
  );
  const putMeta = db.prepare(`
    INSERT INTO meta (key, value) VALUES (?, ?)
    ON CONFLICT (key) DO UPDATE SET value = excluded.value
    WHERE meta.value <> excluded.value
  `);
  const deleteMeta = db.prepare("DELETE FROM meta WHERE key = ?");
  const readRows = db.prepare<StoredRow>(
    "SELECT id, value FROM collection_rows WHERE collection = ? ORDER BY id",
  );
  const readRow = db.prepare<{ value: string }>(
    "SELECT value FROM collection_rows WHERE collection = ? AND id = ?",
  );
  const readIds = db.prepare<{ id: string }>(
    "SELECT id FROM collection_rows WHERE collection = ?",
  );
  const putRow = db.prepare(`
    INSERT INTO collection_rows (collection, id, timestamp, value) VALUES (?, ?, ?, ?)
    ON CONFLICT (collection, id) DO UPDATE
      SET timestamp = excluded.timestamp, value = excluded.value
    WHERE collection_rows.value <> excluded.value
  `);
  const deleteRow = db.prepare(
    "DELETE FROM collection_rows WHERE collection = ? AND id = ?",
  );
  function writeRow(key: string, id: string, row: Record<string, unknown>) {
    const value = encode(row, key);
    const timestamp =
      row.timestamp ?? row.updated_at ?? row.created_at ?? row._creationTime;
    putRow.run(
      key,
      id,
      typeof timestamp === "number" && Number.isFinite(timestamp)
        ? timestamp
        : null,
      value,
    );
  }

  const getMeta = (key: string) => {
    const row = readMeta.get(key);
    return row ? JSON.parse(row.value) : undefined;
  };
  function setMeta(key: string, value: unknown) {
    if (value === undefined) {
      deleteMeta.run(key);
      return;
    }
    const persisted = key === "syncMeta" ? stripScopeCursors(value) : value;
    putMeta.run(key, encode(persisted, key));
  }
  const scopeRecordRows = db.prepare<{ key: string; value: string }>(
    "SELECT key, value FROM meta WHERE key LIKE 'synclog:v1:%' OR key IN ('scopeTombstones', 'scopeDeferredRemovals')",
  );
  function loadScopeRecords(generationId: string, writable: boolean) {
    if (writable)
      db.exec("DELETE FROM meta WHERE key LIKE 'synclog:v1:team:%'");
    return decodeScopeRecords(
      scopeRecordRows
        .all()
        .map(({ key, value }) => ({ key, value: JSON.parse(value) })),
      generationId,
    );
  }
  function writeScopeCommit(
    commit: ScopeDiskCommit,
    generationId: string,
    protectedRows: ReadonlySet<string>,
  ): ScopeCommitResult {
    const cursorKey = scopeCursorPrefix + commit.scope;
    if (commit.mode === "delta") {
      const prior = getMeta(cursorKey) as ScopeCursor | undefined;
      if (prior?.generationId !== generationId)
        throw new ScopeCommitFailure("delta_refused");
    }
    const disk = Object.fromEntries(
      (commit.claims ? scopeRemovalCollections : []).map((collection) => [
        collection,
        Object.fromEntries(
          readRows
            .all(collection)
            .map(({ id, value }) => [id, JSON.parse(value)]),
        ),
      ]),
    );
    const result = splitDiskScopeRemovals(commit, disk, protectedRows);
    const removed: NonNullable<ScopeCommitResult["removed"]> = [];
    for (const change of result.rows) {
      const { collection, id, row } = change;
      if (!WEB_COLLECTION_KEYS.has(collection))
        throw new ScopeCommitFailure("storage");
      if (row) writeRow(collection, id, row);
      else {
        if (commit.mode !== "revoked") {
          const stored = readRow.get(collection, id);
          if (stored)
            removed.push({ ...change, row: JSON.parse(stored.value) });
        }
        deleteRow.run(collection, id);
      }
    }
    if (commit.mode === "revoked")
      db.prepare(
        "DELETE FROM collection_rows WHERE collection = 'removedRows' AND json_extract(value, '$.scope') = ?",
      ).run(commit.scope);
    if (Object.keys(result.deferrals).length)
      setMeta(
        scopeDeferralsKey,
        mergeScopeRecords(
          getMeta(scopeDeferralsKey) as Record<string, ScopeDeferral>,
          result.deferrals,
        ),
      );
    if (commit.tombstone !== undefined)
      setMeta(
        scopeTombstoneKey,
        mergeScopeRecords(
          getMeta(scopeTombstoneKey) as Record<string, ScopeTombstone>,
          { [commit.scope]: commit.tombstone },
        ),
      );
    if (commit.cursor !== undefined) {
      setMeta(
        cursorKey,
        commit.cursor === null ? undefined : { ...commit.cursor, generationId },
      );
    }
    return { ...result, removed };
  }
  function load(
    keys: readonly string[] | undefined,
    context: Record<string, any>,
    afterCommit?: AfterCommit,
  ) {
    const result: Record<string, any> = {};
    for (const key of keys ?? metaKeys) {
      if (!metaKeys.has(key)) continue;
      const value = getMeta(key);
      if (value !== undefined) result[key] = value;
    }
    const loadedMeta = (key: string) =>
      metaKeys.has(key) && (!keys || keys.includes(key))
        ? result[key]
        : getMeta(key);
    const live = loadedMeta("liveInboxIdList");
    const focus = loadedMeta("lastFocusedConversationId");
    const now = Date.now();
    const removedPrefix =
      typeof context.removedRowsWindow === "string"
        ? context.removedRowsWindow + ":"
        : null;
    const tombstones = (
      !keys || keys.includes("removedRows")
        ? getMeta("scopeTombstones")
        : undefined
    ) as Record<string, unknown> | undefined;
    for (const key of keys ?? WEB_COLLECTION_KEYS) {
      if (!WEB_COLLECTION_KEYS.has(key)) continue;
      const rows = [];
      const valid = collectionRowValidator(key);
      for (const { id, value } of readRows.all(key)) {
        let row;
        try {
          row = JSON.parse(value);
        } catch {}
        if (row?._id !== id || (valid && !valid(row))) {
          if (afterCommit) deleteRow.run(key, id);
          continue;
        }
        if (key === "removedRows") {
          if (
            tombstones?.[row.scope] ||
            ((!removedPrefix || !id.startsWith(removedPrefix)) &&
              now - row.at > 7 * 24 * 60 * 60 * 1000)
          ) {
            if (afterCommit) deleteRow.run(key, id);
            continue;
          }
          if (!removedPrefix || !id.startsWith(removedPrefix)) continue;
        }
        rows.push(row);
      }
      if (!rows.length) continue;
      const memoryOnlyDocDetails = key === "docDetails";
      const protectedIds = memoryOnlyDocDetails
        ? (() => {
            const ids = pendingDocDetailIds(
              (context.pending as Record<string, unknown> | undefined) ?? {},
            );
            for (const row of rows) {
              if (isDetailPinned("docDetails", row._id)) ids.add(row._id);
            }
            return ids;
          })()
        : undefined;
      const retained =
        key === "sessions" || key === "conversations"
          ? partitionSessionRetention(
              rows,
              live === undefined ? context.liveInboxIdList : live,
              focus === undefined ? context.lastFocusedConversationId : focus,
              now,
            )
          : memoryOnlyDocDetails
            ? partitionDocDetailRetention(rows, now, protectedIds)
            : COLLECTION_RETENTION[key]?.(rows, now);
      if (afterCommit && retained?.drop.length) {
        if (key === "conversations") {
          afterCommit(() => {
            for (const id of retained.drop) conversationDrops.add(id);
          });
        } else if (!memoryOnlyDocDetails) {
          for (const id of retained.drop) deleteRow.run(key, id);
        }
      }
      const hydrate = collectionRowHydrator(key);
      const kept = (retained?.keep ?? rows).map((row) => {
        const value = hydrate
          ? hydrate(row, { pending: context.pending ?? {} })
          : row;
        if (afterCommit && value !== row) writeRow(key, row._id, value);
        return [row._id, value] as const;
      });
      if (
        kept.length ||
        (key === "conversations" && retained?.keep.length === 0)
      )
        result[key] = Object.fromEntries(kept);
    }
    return Object.keys(result).length ? result : null;
  }
  function write(
    patches: Patch[],
    state: Record<string, any>,
    afterCommit: AfterCommit,
    options?: {
      evictions?: Record<string, string[]>;
      deferSyncMeta?: boolean;
      authorizedDeletes?: Record<string, string[]>;
      removedRowsWindow?: string;
      snapshotDrops?: Record<string, string[]>;
    },
  ) {
    const keys = new Set(
      patches.flatMap(({ path }) => (path.length ? [String(path[0])] : [])),
    );
    for (const key of keys) {
      if (WEB_COLLECTION_KEYS.has(key)) {
        const data = state[key];
        if (!data || typeof data !== "object") continue;
        if (key === "conversations" && conversationDrops.size) {
          const candidateIds = new Set(
            [...conversationDrops].filter((id) => data[id] == null),
          );
          if (candidateIds.size) {
            const byId = new Map<string, any>();
            for (const { id, value } of readRows.all(key)) {
              try {
                byId.set(id, JSON.parse(value));
              } catch {}
            }
            for (const [id, row] of Object.entries(data)) {
              if (!row || typeof row !== "object") continue;
              const prev = byId.get(id);
              byId.set(id, prev ? { ...prev, ...row } : row);
            }
            const { drop } = partitionSessionRetention(
              [...byId.values()],
              state.liveInboxIdList ?? getMeta("liveInboxIdList"),
              state.lastFocusedConversationId ??
                getMeta("lastFocusedConversationId"),
              Date.now(),
            );
            for (const id of drop) {
              if (candidateIds.has(id)) deleteRow.run(key, id);
            }
          }
          afterCommit(() => conversationDrops.clear());
        }
        const pending = state.pending ?? {};
        const batchDrops = options?.snapshotDrops?.[key]?.length
          ? new Set(options.snapshotDrops[key])
          : null;
        const snapshot = hasSnapshotDrops(key) || batchDrops !== null;
        const ids = snapshot ? null : patchedIds(patches, key);
        const evicted = options?.evictions?.[key]
          ? new Set(options.evictions[key])
          : null;
        const authorized = options?.authorizedDeletes
          ? new Set(options.authorizedDeletes[key])
          : authorizedDeletesFor(key);
        const spent: string[] = [];
        const affected =
          ids ??
          new Set([
            ...Object.keys(data),
            ...readIds.all(key).map(({ id }) => id),
          ]);
        for (const id of affected) {
          const row = Object.hasOwn(data, id) ? data[id] : undefined;
          if (row != null) {
            writeRow(key, id, row);
          } else if (
            !evicted?.has(id) &&
            (batchDrops?.has(id) ||
              deleteAllowed(
                key,
                id,
                pending,
                options?.removedRowsWindow,
                authorized,
              ))
          ) {
            deleteRow.run(key, id);
            if (authorized?.has(id)) spent.push(id);
          }
        }
        if (spent.length && !options?.authorizedDeletes)
          afterCommit(() => clearAuthorizedDeletes(key, spent));
        if (snapshot) afterCommit(() => clearSnapshotDrops(key));
      } else if (metaKeys.has(key) && key !== "syncMeta") {
        setMeta(key, state[key]);
      }
    }
    if (!options?.deferSyncMeta && keys.has("syncMeta"))
      setMeta("syncMeta", state.syncMeta);
  }

  function deleteDocDetails(ids: readonly string[]): string[] {
    for (const id of ids) deleteRow.run("docDetails", id);
    return [...ids];
  }

  function readDocDetailRefs(): CachedDocDetailRef[] {
    const refs: CachedDocDetailRef[] = [];
    for (const { id, value } of readRows.all("docDetails")) {
      try {
        const row = JSON.parse(value) as {
          workspace?: unknown;
          _cachedAt?: unknown;
        };
        refs.push({
          _id: id,
          workspace:
            typeof row.workspace === "string" ? row.workspace : undefined,
          cachedAt:
            typeof row._cachedAt === "number" && Number.isFinite(row._cachedAt)
              ? row._cachedAt
              : null,
        });
      } catch {}
    }
    return refs.sort((a, b) => {
      if (a.cachedAt == null && b.cachedAt == null) return 0;
      if (a.cachedAt == null) return -1;
      if (b.cachedAt == null) return 1;
      return a.cachedAt - b.cachedAt;
    });
  }

  return {
    getMeta,
    setMeta,
    loadScopeRecords,
    writeScopeCommit,
    load,
    write,
    deleteDocDetails,
    readDocDetailRefs,
    resetRetention: () => conversationDrops.clear(),
  };
}
