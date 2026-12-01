import { authPrincipal } from "../lib/authPrincipal";
import { readJournalProtectedRows, writePatchesToIDB } from "./idb-cache";
import { cacheEvictionsFor, withoutEvictionPatches } from "./cache-eviction";
import {
  followerPersistencePatches,
  isReplicatedApply,
  type CollectionState,
} from "./followerPersistence";
import type { Patch } from "mutative";

export function createFollowerPersistenceWriter(getState: () => object) {
  const remembered = new Set<string>();
  return (patches: Patch[], state: object) => {
    if (isReplicatedApply()) return;
    const principal = authPrincipal.current();
    const authEpoch = authPrincipal.epoch();
    const data = state as CollectionState;
    const floor = (state as { syncLogFloorEpoch?: number }).syncLogFloorEpoch;
    const unresolved: Patch[] = [];
    const local = followerPersistencePatches(
      patches,
      state,
      remembered,
      undefined,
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
