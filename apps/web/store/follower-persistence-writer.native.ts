import type { Patch } from "mutative";
import { writePatchesToIDB } from "./idb-cache";
import { followerPersistencePatches } from "./followerPersistence";

export function createFollowerPersistenceWriter(_getState: () => object) {
  const remembered = new Set<string>();
  return (patches: Patch[], state: object) => {
    const local = followerPersistencePatches(patches, state, remembered);
    if (local.length) return writePatchesToIDB(local, state);
  };
}
