import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { cacheStorage, writePatchesToIDB } from "../../store/idb-cache";
import { _reopenForTests, db } from "../../store/persistence/db";
import { writeOwnerStamp } from "../../store/persistence/ownership";

export async function seedCachedDocDetail(
  owner: string,
  id: string,
  row: Record<string, unknown> & { updated_at: number },
  cache: "cold" | "warm" | "old",
): Promise<void> {
  await _reopenForTests({ indexedDB: new IDBFactory(), IDBKeyRange });
  await db.meta.put({ key: "currentUser", value: { _id: owner } });
  await writeOwnerStamp(owner, "test-fixture");
  await cacheStorage.purgeLocalCache({
    keepPendingInputFor: owner,
    reason: "test-reset",
  });
  if (cache === "cold") return;
  const cached = {
    ...row,
    _cachedAt: cache === "old" ? row.updated_at : Date.now(),
  };
  writePatchesToIDB(
    [{ op: "replace", path: ["docDetails", id], value: cached }],
    { docDetails: { [id]: cached }, pending: {} },
  );
  await cacheStorage.flushPersistence();
}
