import { patchedIds } from "@platform/engine";
import {
  encode,
  type AfterCommit,
  type SqliteDriver,
} from "@platform/engine/sqlite";
import type { Patch } from "mutative";
import {
  partitionDocDetailRetention,
  partitionSessionRetention,
  pendingDocDetailIds,
} from "../cache-retention";
import type { CachedDocDetailRef } from "../cached-rows";
import {
  authorizedDeletesFor,
  clearAuthorizedDeletes,
  clearSnapshotDrops,
  deleteAllowed,
  hasSnapshotDrops,
} from "../collection-diff";
import { stripScopeCursors } from "../sync-meta";

export type RetentionPartition = (
  rows: any[],
  now: number,
) => { keep: any[]; drop: string[] };

export type CollectionRules = {
  collectionKeys: ReadonlySet<string>;
  metaKeys: ReadonlySet<string>;
  retention: Readonly<Record<string, RetentionPartition | undefined>>;
  rowValidator(key: string): ((row: any) => boolean) | undefined;
  rowHydrator(
    key: string,
  ): ((row: any, context: { pending: Record<string, any> }) => any) | undefined;
  isDetailPinned(key: string, id: string): boolean;
};

const JOURNAL_KEYS: readonly string[] = [
  "pending",
  "pendingMessages",
  "queuedMessages",
];

type StoredRow = { id: string; value: string };

export function collectionStorage(db: SqliteDriver, rules: CollectionRules) {
  const collectionKeys = rules.collectionKeys;
  const metaKeys = new Set(
    [...rules.metaKeys].filter((key) => !JOURNAL_KEYS.includes(key)),
  );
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
  const scopeMetaRows = db.prepare<{ key: string; value: string }>(
    "SELECT key, value FROM meta WHERE key LIKE 'synclog:v1:%' OR key IN ('scopeTombstones', 'scopeDeferredRemovals')",
  );
  const deleteScopeRemovedRows = db.prepare(
    "DELETE FROM collection_rows WHERE collection = 'removedRows' AND json_extract(value, '$.scope') = ?",
  );
  const collectionRows = {
    all(collection: string): Array<{ id: string; row: any }> {
      return readRows
        .all(collection)
        .map(({ id, value }) => ({ id, row: JSON.parse(value) }));
    },
    get(collection: string, id: string): any {
      const stored = readRow.get(collection, id);
      return stored ? JSON.parse(stored.value) : undefined;
    },
    put: writeRow,
    delete(collection: string, id: string) {
      deleteRow.run(collection, id);
    },
  };
  const scopeMeta = {
    entries(): Array<{ key: string; value: unknown }> {
      return scopeMetaRows
        .all()
        .map(({ key, value }) => ({ key, value: JSON.parse(value) }));
    },
    deleteTeamCursors() {
      db.exec("DELETE FROM meta WHERE key LIKE 'synclog:v1:team:%'");
    },
    deleteRemovedRows(scope: string) {
      deleteScopeRemovedRows.run(scope);
    },
  };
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
    for (const key of keys ?? collectionKeys) {
      if (!collectionKeys.has(key)) continue;
      const rows = [];
      const valid = rules.rowValidator(key);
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
              if (rules.isDetailPinned("docDetails", row._id)) ids.add(row._id);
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
            : rules.retention[key]?.(rows, now);
      if (afterCommit && retained?.drop.length) {
        if (key === "conversations") {
          afterCommit(() => {
            for (const id of retained.drop) conversationDrops.add(id);
          });
        } else if (!memoryOnlyDocDetails) {
          for (const id of retained.drop) deleteRow.run(key, id);
        }
      }
      const hydrate = rules.rowHydrator(key);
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
      if (collectionKeys.has(key)) {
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
    rows: collectionRows,
    scopeMeta,
    load,
    write,
    deleteDocDetails,
    readDocDetailRefs,
    resetRetention: () => conversationDrops.clear(),
  };
}
