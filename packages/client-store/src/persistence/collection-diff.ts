import { noteSnapshotSync as noteCollectionSnapshot } from "@codecast/persistence/collection-diff";
import { WEB_COLLECTION_KEYS } from "../client-sync-registry";

export * from "@codecast/persistence/collection-diff";

export function noteSnapshotSync(
  key: string,
  incomingIds: Iterable<string>,
  droppedIds: Iterable<string>,
): void {
  if (WEB_COLLECTION_KEYS.has(key))
    noteCollectionSnapshot(key, incomingIds, droppedIds);
}
