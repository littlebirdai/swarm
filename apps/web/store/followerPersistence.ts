import { authPrincipal } from "../lib/authPrincipal";
import { readJournalProtectedRows, writePatchesToIDB } from "./idb-cache";
import { cacheEvictionsFor, withoutEvictionPatches } from "./cache-eviction";
import type { Patch } from "mutative";
import {
  CLIENT_SYNC_REGISTRY,
  type ClientSyncRegistryEntry,
  REPLICATION_CLASSIFICATION,
  WEB_COLLECTION_ID_KINDS,
} from "./clientSyncRegistry";
import {
  isProtectedRow,
  pendingRowKey,
} from "./persistence/sqlite/protected-rows";

type CollectionState = Record<string, Record<string, unknown> | undefined>;
const noJournalRows = new Set<string>();
let replicated = false;

export function withReplicatedApply<T>(apply: () => T): T {
  const previous = replicated;
  replicated = true;
  try {
    return apply();
  } finally {
    replicated = previous;
  }
}

export function followerPersistencePatches(
  patches: Patch[],
  state: object = {},
  remembered: Set<string> = new Set(),
  durable: ReadonlySet<string> = noJournalRows,
  unresolved?: Patch[],
): Patch[] {
  if (replicated) return [];
  const data = state as CollectionState;
  const journal = new Set([
    ...durable,
    ...Object.entries(data.pending ?? {}).map(([key, value]) =>
      pendingRowKey(key, (value as { type?: string } | undefined)?.type),
    ),
  ]);
  const result: Patch[] = [];
  for (const patch of patches) {
    if (patch.path[0] === "removedRows") continue;
    const key = String(patch.path[0]) as keyof typeof CLIENT_SYNC_REGISTRY;
    const entry: ClientSyncRegistryEntry | undefined =
      CLIENT_SYNC_REGISTRY[key];
    if (
      REPLICATION_CLASSIFICATION[key] === "local" &&
      entry?.persistence?.perWindow
    ) {
      result.push(patch);
      continue;
    }
    if (!WEB_COLLECTION_ID_KINDS.has(key)) continue;
    const prefix = `${key}:`;
    const rows = data[key] ?? {};
    if (patch.path.length === 1) {
      for (const [id, value] of Object.entries(rows)) {
        const rowPatch = { op: "replace" as const, path: [key, id], value };
        if (isProtectedRow(key, id, value, journal)) {
          remembered.add(prefix + id);
          result.push(rowPatch);
        } else unresolved?.push(rowPatch);
      }
      for (const name of remembered) {
        if (!name.startsWith(prefix)) continue;
        const id = name.slice(prefix.length);
        if (Object.hasOwn(rows, id)) continue;
        remembered.delete(name);
        result.push({ op: "remove", path: [key, id] });
      }
      continue;
    }
    const id = String(patch.path[1]);
    const row = rows[id];
    if (
      row === undefined &&
      (remembered.delete(prefix + id) || isProtectedRow(key, id, row, journal))
    ) {
      result.push(patch);
    } else if (row !== undefined && isProtectedRow(key, id, row, journal)) {
      remembered.add(prefix + id);
      result.push(patch);
    } else unresolved?.push(patch);
  }
  return result;
}

export function createFollowerPersistenceWriter(getState: () => object) {
  const remembered = new Set<string>();
  return (patches: Patch[], state: object) => {
    if (replicated) return;
    const principal = authPrincipal.current();
    const authEpoch = authPrincipal.epoch();
    const data = state as CollectionState;
    const floor = (state as { syncLogFloorEpoch?: number }).syncLogFloorEpoch;
    const unresolved: Patch[] = [];
    const local = followerPersistencePatches(
      patches,
      state,
      remembered,
      noJournalRows,
      principal ? unresolved : undefined,
    );
    const immediate = local.length
      ? writePatchesToIDB(local, state)
      : undefined;
    const deferred = withoutEvictionPatches(
      unresolved,
      cacheEvictionsFor(unresolved, data),
    );
    if (!principal || !deferred.length) return immediate;

    return Promise.all([
      immediate,
      readJournalProtectedRows(principal).then((journal) => {
        const current = getState() as CollectionState & {
          syncLogFloorEpoch?: number;
        };
        if (
          authPrincipal.current() !== principal ||
          authPrincipal.epoch() !== authEpoch ||
          current.syncLogFloorEpoch !== floor
        )
          return;
        const candidates = deferred.filter(({ path: [collection, id] }) => {
          const key = String(collection);
          const row = String(id);
          return (
            journal.has(`${key}:${row}`) &&
            current[key]?.[row] === data[key]?.[row]
          );
        });
        const rows = followerPersistencePatches(
          candidates,
          current,
          remembered,
          journal,
        );
        if (rows.length) return writePatchesToIDB(rows, current);
      }),
    ]).then(() => {});
  };
}
