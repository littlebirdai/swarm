import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { replaceGlobals } from "../../test-helpers/globals";
import { installBrowserSqliteWorker } from "../persistence/sqlite/__tests__/browser-worker-globals";
import {
  AUTH_JWT_STORAGE_KEY,
  issueFakeToken,
  mapStorage,
} from "./fixtures/fakeAuthToken";

test("ready boot prunes include locks absent from SQLite and the live outbox", async () => {
  const directory = mkdtempSync(join(tmpdir(), "sqlite-orphaned-includes-"));
  const localStorage = mapStorage();
  localStorage.setItem(AUTH_JWT_STORAGE_KEY, issueFakeToken("userA"));
  const restore = replaceGlobals({ window: new EventTarget(), localStorage });
  const worker = installBrowserSqliteWorker(directory);
  const { _reopenForTests, db } = await import("../persistence/db");
  const { cacheStorage } = await import("../idb-cache");
  const { rebootPersistence, clearProtectedInboxMemory, useInboxStore } =
    await import("../inboxStore");
  const { sqliteCachePhase } =
    await import("../persistence/sqlite/store-runtime");
  try {
    await _reopenForTests({ indexedDB: new IDBFactory(), IDBKeyRange });
    await rebootPersistence();
    expect(sqliteCachePhase()).toBe("ready");
    const row = "a".repeat(32);
    const outbox = "b".repeat(32);
    const orphan = "c".repeat(32);
    const excluded = "d".repeat(32);
    const pending = {
      [`tasks:${row}`]: { type: "include", ts: Date.now(), value: null },
      [`tasks:${outbox}`]: { type: "include", ts: Date.now(), value: null },
      [`tasks:${orphan}`]: { type: "include", ts: Date.now(), value: null },
      [`tasks:${excluded}`]: { type: "exclude", ts: Date.now(), value: null },
    };
    const tasks = { [row]: { _id: row, title: "On disk", short_id: "ct-1" } };
    await cacheStorage.writePatches(
      [
        { op: "replace", path: ["pending"], value: pending },
        { op: "replace", path: ["tasks"], value: tasks },
      ],
      { pending, tasks },
    );
    await cacheStorage.flushPersistence();
    await cacheStorage.enqueueDispatch({
      id: "send",
      action: "stageExpandLeaf",
      patches: null,
      result: null,
      args: [],
      ts: Date.now(),
      accountId: "userA",
      pendingKeys: [`tasks:${outbox}`],
    });
    expect(await db.pendingEntries.count()).toBe(4);

    clearProtectedInboxMemory();
    let atPaint: string[] = [];
    const stop = useInboxStore.subscribe((state, previous) => {
      if (state.clientStateInitialized && !previous.clientStateInitialized)
        atPaint = Object.keys(state.pending);
    });
    try {
      await rebootPersistence();
    } finally {
      stop();
    }

    expect(atPaint).toContain(`tasks:${orphan}`);
    expect(Object.keys(useInboxStore.getState().pending).sort()).toEqual(
      [`tasks:${row}`, `tasks:${outbox}`, `tasks:${excluded}`].sort(),
    );
    expect(await db.pendingEntries.get(`tasks:${orphan}`)).toBeUndefined();
    expect(await db.pendingEntries.count()).toBe(3);
  } finally {
    db.close();
    worker.restore();
    restore();
    for (const sqlite of worker.databases) sqlite.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
