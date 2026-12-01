import { removedRowsWindowId } from "../removed-rows";
import { patchesOutsideScopeRows } from "../scope-write-context";
import { authPrincipal } from "../../lib/authPrincipal";
import { cacheEvictionsFor, withoutEvictionPatches } from "../cache-eviction";
import type { Patch } from "mutative";
import { writePendingEntries } from "./pending-entries";
import { partitionSessionRetention } from "../cacheRetention";
import {
  _resetSnapshotLedger,
  clearAuthorizedDeletes,
  createCoalescedWriter,
  deleteAllowed,
  diffCollection,
  diffPatchedRows,
  durableDeletes,
  hasSnapshotDrops,
  patchedIds,
} from "../idb-collection-diff";
import {
  connectLivenessLane,
  flushLivenessWrites,
  holdLiveMeta,
  holdLivenessRows,
  holdLivenessSyncMeta,
  resetLivenessLane,
} from "./idb-liveness-lane";
import {
  bindWindowFlush,
  COLLECTION_TABLES,
  db,
  registerTestReopen,
} from "./db";
import { persistenceOwned } from "./ownership";
import { deleteInBatches } from "./retention";
import { META_KEYS } from "./schema";
import { _hydrating } from "./hydration";
import { storageTimings } from "./storage-timings";

// What each collection table currently holds on disk, by id → row reference.
// Lets writePatchesToIDB persist only the rows that actually changed (and delete
// the ones that disappeared) instead of clearing + re-pouring the whole table.
// Seeded from loadCache so the first post-hydrate write diffs against disk, not
// an empty set (which would leave pruned rows stranded as ghosts).
export const lastPersisted = new Map<string, Map<string, any>>();

let conversationRetentionDrops = new Set<string>();

export function noteConversationRetentionDrops(ids: string[]) {
  for (const id of ids) conversationRetentionDrops.add(id);
}

// Test hook: the shadow lives at module scope and would otherwise leak across
// tests that reset the underlying storage out from under it.
export function _resetPersistedShadow() {
  lastPersisted.clear();
}

const pendingMetaKeys = new Set<string>();
let inFlightMetaWrites = 0;
let inFlightCollectionWrites = 0;

const metaWriter = createCoalescedWriter((key, value) => {
  pendingMetaKeys.delete(key);
  const write = db.meta.put({ key, value });
  inFlightMetaWrites++;
  write
    .catch(() => {})
    .finally(() => {
      inFlightMetaWrites--;
    });
}, 250);
connectLivenessLane({
  db,
  tables: COLLECTION_TABLES,
  lastPersisted,
  writable: () => !_hydrating && persistenceOwned(),
  flushMeta: () => metaWriter.flush(),
});

bindWindowFlush(() => {
  metaWriter.flush();
  flushLivenessWrites();
});
export function writePatchesToIDB(patches: Patch[], state: any) {
  if (_hydrating || !persistenceOwned()) return;

  patches = patchesOutsideScopeRows(patches);
  const evictions = cacheEvictionsFor(patches, state);
  patches = withoutEvictionPatches(patches, evictions);
  const affectedKeys = new Set<string>();
  for (const patch of patches) {
    const path = patch.path as (string | number)[];
    if (path.length > 0) affectedKeys.add(String(path[0]));
  }

  let pendingWrite: Promise<void> | undefined;
  for (const key of affectedKeys) {
    if (key === "pendingMessages" || key === "queuedMessages") continue;
    const table = COLLECTION_TABLES[key];
    if (table) {
      const data = state[key];
      if (data && typeof data === "object") {
        const started = performance.now();
        const prevShadow = lastPersisted.get(key);
        const pending = state.pending || {};
        // NEVER wipe the cache from a store-shrink: durableDeletes keeps every
        // delete that nothing authorized (an exclude, a stub id, a snapshot
        // prune) on disk AND in the shadow, so a whole-collection wipe is
        // structurally impossible. The rule and its reasons live there.
        // The patches name the rows this write touched, so only those are compared: a write
        // of a few rows into a big collection costs the rows. A whole-collection replace,
        // or snapshot drops only a full diff can find, take the full diff.
        // A row whose change is only liveness fields waits for the liveness lane's flush.
        const ids = holdLivenessRows(
          key,
          prevShadow,
          prevShadow && !hasSnapshotDrops(key)
            ? patchedIds(patches, key)
            : null,
          data,
          state,
        );
        const windowId =
          key === "removedRows" ? removedRowsWindowId() : undefined;
        let puts: any[];
        let deletes: string[];
        if (prevShadow && ids) {
          ({ puts, deletes } = diffPatchedRows(
            prevShadow,
            data,
            ids,
            (id) =>
              !evictions.some((row) => row.key === key && row.id === id) &&
              deleteAllowed(key, id, pending, windowId),
          ));
        } else {
          const diff = diffCollection(prevShadow, data);
          puts = diff.puts;
          deletes = durableDeletes(
            key,
            diff.deletes,
            pending,
            prevShadow,
            diff.next,
            evictions.length
              ? new Set(
                  evictions
                    .filter((row) => row.key === key)
                    .map((row) => row.id),
                )
              : undefined,
            windowId,
          );
          lastPersisted.set(key, diff.next);
        }
        if (puts.length || deletes.length) {
          storageTimings.recordWrite(
            "collection_prepare",
            performance.now() - started,
          );
          // One transaction so a row is never momentarily absent: removed rows
          // and changed rows commit together, and unchanged rows are never
          // touched. Replaces the old clear()+bulkPut full-table rewrite.
          const write = db.transaction("rw", table, async () => {
            if (deletes.length) await table.bulkDelete(deletes);
            if (puts.length) await table.bulkPut(puts);
          });
          inFlightCollectionWrites++;
          write
            .then(() => clearAuthorizedDeletes(key, deletes))
            .catch(() => {})
            .finally(() => {
              inFlightCollectionWrites--;
            });
        }
        // Followers also hydrate. Leave disk retention to the next host write.
        if (key === "conversations" && conversationRetentionDrops.size) {
          const queued = conversationRetentionDrops;
          const candidates = [...queued];
          queued.clear();
          inFlightCollectionWrites++;
          void deleteInBatches(
            {
              bulkDelete: (batch) =>
                db.transaction("rw", table, async () => {
                  if (
                    queued !== conversationRetentionDrops ||
                    !persistenceOwned()
                  )
                    return;
                  const shadow = lastPersisted.get(key);
                  const absent = batch.filter(
                    (id) => !(id in data) && !shadow?.has(id),
                  );
                  if (!absent.length) return;
                  const rows = (await table.bulkGet(absent)).filter(
                    (row) => row !== undefined,
                  );
                  // Include the held rows so the retention cap still applies to this batch.
                  const { drop } = partitionSessionRetention(
                    [...(shadow?.values() ?? []), ...rows],
                    state.liveInboxIdList,
                    state.lastFocusedConversationId,
                    Date.now(),
                  );
                  const dropped = new Set(drop);
                  const expired = rows
                    .filter((row) => dropped.has(row._id))
                    .map((row) => row._id);
                  if (expired.length) await table.bulkDelete(expired);
                }),
            },
            candidates,
          ).finally(() => {
            inFlightCollectionWrites--;
          });
        }
      }
    } else if (key === "pending") {
      // The pending map goes to disk with the action that changed it, as its outbox row does: a lock that
      // waited for a quiet spell was lost with a page killed in between, and the reload showed a stale push
      // over its own parked write. (A big write plants a few hundred locks, never one per field it touches.)
      const write = writePendingEntries(patches, state.pending);
      inFlightCollectionWrites++;
      pendingWrite = write
        .catch(() => {})
        .finally(() => {
          inFlightCollectionWrites--;
        });
    } else if (key === "syncMeta") {
      holdLivenessSyncMeta(state);
    } else if (META_KEYS.has(key)) {
      if (holdLiveMeta(key, state)) continue;
      // Any other meta blob: its latest value once per quiet spell, never once per action. Page hide flushes it.
      pendingMetaKeys.add(key);
      metaWriter.write(key, state[key]);
    }
  }
  return pendingWrite;
}

export async function deleteInvalidatedDocDetails(
  ids: readonly string[],
  current: (id: string) => boolean,
  archive?: { accountId: string; dispatchedAt: number },
): Promise<string[]> {
  const owner = archive?.accountId ?? authPrincipal.current();
  if (!owner || !persistenceOwned()) return [];
  const table = COLLECTION_TABLES.docDetails;
  const shadow = lastPersisted.get("docDetails");
  const previous = new Map(ids.map((id) => [id, shadow?.get(id)]));
  const tables = archive ? [table, db.dispatchOutbox] : [table];
  const deleted = await db.transaction("rw", tables, async () => {
    const restores = new Set<string>();
    if (archive) {
      for (const entry of await db.dispatchOutbox.toArray()) {
        if (
          entry.action === "restoreArchivedDoc" &&
          (!entry.accountId || entry.accountId === archive.accountId) &&
          entry.ts >= archive.dispatchedAt &&
          typeof entry.args?.[0] === "string"
        )
          restores.add(entry.args[0]);
      }
    }
    if (!persistenceOwned() || authPrincipal.current() !== owner) return [];
    const confirmed = ids.filter((id) => !restores.has(id) && current(id));
    if (confirmed.length) await table.bulkDelete(confirmed);
    return confirmed;
  });
  for (const id of deleted)
    if (current(id) && shadow?.get(id) === previous.get(id)) shadow?.delete(id);
  return deleted;
}

/** Dexie writes only the diffed rows and lands them itself; nothing is held
 *  back. The native engine schedules whole-blob writes and drains them here. */
export async function flushPersistence(): Promise<void> {}

export function flushPendingMetaWrites(): void {
  metaWriter.flush();
}

export function hasPendingCollectionWrites(): boolean {
  return (
    pendingMetaKeys.size > 0 ||
    inFlightMetaWrites > 0 ||
    inFlightCollectionWrites > 0
  );
}

export function resetCollectionWrites() {
  // A meta value still waiting to be written belongs to the cache being purged.
  metaWriter.drop();
  pendingMetaKeys.clear();
  resetLivenessLane();
  lastPersisted.clear();
  conversationRetentionDrops = new Set();
}

registerTestReopen(_resetSnapshotLedger);
