import { expect, spyOn, test } from "bun:test";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { installSignedInPrincipal } from "./fixtures/signedInPrincipal";
import { cacheStorage } from "../idb-cache";
import { rebootPersistence, useInboxStore } from "../inboxStore";
import { _reopenForTests, db } from "../persistence/db";
import { installAuthPrincipalBoundary } from "../principalBoundary";
import { waitUntil } from "../persistence/sqlite/__tests__/worker-testkit";

test("a same-account SQLite reset drains the kept outbox once after reboot", async () => {
  installSignedInPrincipal();
  await _reopenForTests({ indexedDB: new IDBFactory(), IDBKeyRange });
  const stop = installAuthPrincipalBoundary();
  const state = () =>
    useInboxStore.getState() as ReturnType<typeof useInboxStore.getState> & {
      _drainOutbox(): void;
    };
  const drains: boolean[] = [];
  const drain = spyOn(state(), "_drainOutbox").mockImplementation(() => {
    drains.push(state().clientStateInitialized);
  });
  try {
    await rebootPersistence();
    expect(drains).toEqual([]);
    await cacheStorage.purgeLocalCache({ reason: "reset" });
    await waitUntil(() => drains.length !== 0, 1000, "drain after reset");
    expect(drains).toEqual([true]);
  } finally {
    drain.mockRestore();
    stop();
    db.close();
  }
});
