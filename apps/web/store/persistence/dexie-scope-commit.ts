import {
  splitDiskScopeRemovals,
  scopeRemovalCollections,
} from "../scope-removals";
import { decodeOutboxRow } from "./outbox-row";
import {
  scopeCollections,
  scopeRowsByCollection,
  type HeldScopeRows,
} from "../scope-replay-rows";
import { authPrincipal } from "../../lib/authPrincipal";
import {
  decodeScopeRecords,
  legacyTeamCursorPrefix,
  ensureScopeFence,
  mergeScopeRecords,
  scopeCursorPrefix,
  scopeDeferralsKey,
  scopeTombstoneKey,
  ScopeCommitFailure,
  type ScopeDeferral,
  type ScopeDiskCommit,
  type ScopeTombstone,
} from "../scope-commit";
import { lastPersisted } from "./collection-writer";
import { COLLECTION_TABLES, db } from "./db";
import { forgetLivenessRows } from "./idb-liveness-lane";
import { loadOutboxStrict, type OutboxEntry } from "./outbox";

async function readScopeRecords(fence: () => boolean, forReplica: boolean) {
  ensureScopeFence(fence);
  const principal = authPrincipal.current();
  ensureScopeFence(() => principal !== null && fence());
  const rows = await db.transaction("rw", db.meta, async () => {
    const values = await db.meta
      .where("key")
      .startsWith(scopeCursorPrefix)
      .toArray();
    ensureScopeFence(fence);
    const other = await db.meta.bulkGet([scopeTombstoneKey, scopeDeferralsKey]);
    ensureScopeFence(fence);
    if (forReplica || values.length || other.some((row) => row !== undefined)) {
      const owner = await db.meta.get("cacheOwner");
      ensureScopeFence(
        () =>
          fence() &&
          authPrincipal.current() === principal &&
          (!owner || owner.value?.principal === principal),
      );
    }
    const retired = values.filter(({ key }) =>
      key.startsWith(legacyTeamCursorPrefix),
    );
    if (retired.length) await db.meta.bulkDelete(retired.map(({ key }) => key));
    return [...values, ...other.filter((row) => row !== undefined)];
  });
  ensureScopeFence(fence);
  return decodeScopeRecords(rows);
}

export function loadScopeRecords(fence: () => boolean) {
  return readScopeRecords(fence, false);
}

export async function loadScopeReplica(fence: () => boolean) {
  ensureScopeFence(fence);
  return db.transaction(
    "rw",
    [db.meta, ...scopeCollections.map((key) => COLLECTION_TABLES[key])],
    async () => {
      const records = await readScopeRecords(fence, true);
      const entries = await Promise.all(
        scopeCollections.map(async (key) => {
          const rows = await COLLECTION_TABLES[key].toArray();
          ensureScopeFence(fence);
          return [
            key,
            Object.fromEntries(rows.map((row) => [row._id, row])),
          ] as const;
        }),
      );
      return {
        records,
        rows: Object.fromEntries(entries) as HeldScopeRows,
        didAdopt() {
          for (const [key, rows] of entries)
            lastPersisted.set(key, new Map(Object.entries(rows)));
        },
      };
    },
  );
}

export async function writeScopeCommit(
  commit: ScopeDiskCommit,
  fence: () => boolean,
  rowKeys: (entry: OutboxEntry) => Iterable<string>,
  memoryProtected: () => ReadonlySet<string>,
) {
  const principal = authPrincipal.current();
  const current = () =>
    principal !== null && principal === authPrincipal.current() && fence();
  ensureScopeFence(current);
  const outbox = await loadOutboxStrict();
  ensureScopeFence(current);
  const tables = new Map<string, (typeof COLLECTION_TABLES)[string]>(
    commit.rows.map(({ collection }) => [
      collection,
      COLLECTION_TABLES[collection],
    ]),
  );
  const diskKeys = commit.claims ? scopeRemovalCollections : [];
  for (const key of diskKeys)
    if (COLLECTION_TABLES[key]) tables.set(key, COLLECTION_TABLES[key]);
  if (commit.mode === "revoked")
    tables.set("removedRows", COLLECTION_TABLES.removedRows);
  if ([...tables.values()].some((table) => !table))
    throw new ScopeCommitFailure("storage");
  const committed = await db.transaction(
    "rw",
    [db.meta, db.dispatchOutbox, ...tables.values()],
    async () => {
      ensureScopeFence(current);
      const diskOutbox = (await db.dispatchOutbox.toArray()).map(
        decodeOutboxRow,
      );
      ensureScopeFence(current);
      const protectedRows = new Set(memoryProtected());
      for (const entry of [...outbox, ...diskOutbox]) {
        if (entry.accountId === principal || entry.accountId === undefined) {
          for (const key of rowKeys(entry)) protectedRows.add(key);
        }
      }
      const disk = Object.fromEntries(
        await Promise.all(
          diskKeys.map(async (key) => {
            const rows = (await tables.get(key)?.toArray()) ?? [];
            ensureScopeFence(current);
            return [
              key,
              Object.fromEntries(rows.map((row: any) => [row._id, row])),
            ];
          }),
        ),
      );
      const result = splitDiskScopeRemovals(commit, disk, protectedRows);
      const grouped = scopeRowsByCollection(result.rows);
      for (const [key, changes] of grouped) {
        const table = tables.get(key)!;
        const writes = changes.flatMap(({ row }) => (row ? [row] : []));
        const deletes = changes.flatMap(({ id, row }) => (row ? [] : [id]));
        if (writes.length) {
          await table.bulkPut(writes);
          ensureScopeFence(current);
        }
        if (deletes.length) {
          await table.bulkDelete(deletes);
          ensureScopeFence(current);
        }
      }
      if (commit.mode === "revoked") {
        await COLLECTION_TABLES.removedRows
          .filter((row) => row.scope === commit.scope)
          .delete();
        ensureScopeFence(current);
      }
      if (Object.keys(result.deferrals).length) {
        const stored = await db.meta.get(scopeDeferralsKey);
        ensureScopeFence(current);
        await db.meta.put({
          key: scopeDeferralsKey,
          value: mergeScopeRecords(
            stored?.value as Record<string, ScopeDeferral>,
            result.deferrals,
          ),
        });
        ensureScopeFence(current);
      }
      if (commit.tombstone !== undefined) {
        const stored = await db.meta.get(scopeTombstoneKey);
        ensureScopeFence(current);
        await db.meta.put({
          key: scopeTombstoneKey,
          value: mergeScopeRecords(
            stored?.value as Record<string, ScopeTombstone>,
            { [commit.scope]: commit.tombstone },
          ),
        });
        ensureScopeFence(current);
      }
      if (commit.cursor !== undefined) {
        const key = `${scopeCursorPrefix}${commit.scope}`;
        if (commit.cursor === null) await db.meta.delete(key);
        else await db.meta.put({ key, value: commit.cursor });
        ensureScopeFence(current);
      }
      return result;
    },
  );
  ensureScopeFence(current);
  forgetLivenessRows(committed.rows);
  for (const { collection, id, row } of committed.rows) {
    let shadow = lastPersisted.get(collection);
    if (row) {
      if (!shadow) lastPersisted.set(collection, (shadow = new Map()));
      shadow.set(id, row);
    } else shadow?.delete(id);
  }
  return committed;
}
