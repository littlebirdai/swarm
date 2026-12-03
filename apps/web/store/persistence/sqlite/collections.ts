import {
  collectionStorage as codecastCollectionStorage,
  type CollectionRules,
} from "@codecast/persistence/sqlite/collections";
import { isDetailPinned } from "@codecast/inbox/detail-rows";
import { COLLECTION_RETENTION } from "../../cacheRetention";
import {
  collectionRowHydrator,
  collectionRowValidator,
  WEB_COLLECTION_KEYS,
} from "../../clientSyncRegistry";
import {
  decodeScopeRecords,
  mergeScopeRecords,
  scopeCursorPrefix,
  scopeDeferralsKey,
  scopeTombstoneKey,
  ScopeCommitFailure,
  type ScopeCommitResult,
  type ScopeCursor,
  type ScopeDeferral,
  type ScopeDiskCommit,
  type ScopeTombstone,
} from "../../scope-commit";
import {
  scopeRemovalCollections,
  splitDiskScopeRemovals,
} from "../../scope-removals";
import { META_KEYS } from "../schema";
import type { SqliteDriver } from "./schema";

export const webCollectionRules: CollectionRules = {
  collectionKeys: WEB_COLLECTION_KEYS,
  metaKeys: META_KEYS,
  retention: COLLECTION_RETENTION,
  rowValidator: collectionRowValidator,
  rowHydrator: collectionRowHydrator,
  isDetailPinned,
};

export function collectionStorage(db: SqliteDriver) {
  const storage = codecastCollectionStorage(db, webCollectionRules);
  const { getMeta, setMeta, rows, scopeMeta } = storage;
  function loadScopeRecords(generationId: string, writable: boolean) {
    if (writable) scopeMeta.deleteTeamCursors();
    return decodeScopeRecords(scopeMeta.entries(), generationId);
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
          rows.all(collection).map(({ id, row }) => [id, row]),
        ),
      ]),
    );
    const result = splitDiskScopeRemovals(commit, disk, protectedRows);
    const removed: NonNullable<ScopeCommitResult["removed"]> = [];
    for (const change of result.rows) {
      const { collection, id, row } = change;
      if (!WEB_COLLECTION_KEYS.has(collection))
        throw new ScopeCommitFailure("storage");
      if (row) rows.put(collection, id, row);
      else {
        if (commit.mode !== "revoked") {
          const stored = rows.get(collection, id);
          if (stored !== undefined) removed.push({ ...change, row: stored });
        }
        rows.delete(collection, id);
      }
    }
    if (commit.mode === "revoked") scopeMeta.deleteRemovedRows(commit.scope);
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
  return { ...storage, loadScopeRecords, writeScopeCommit };
}
