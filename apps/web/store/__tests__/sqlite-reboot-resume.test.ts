import { expect, spyOn, test } from "bun:test";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { replaceGlobals } from "../../test-helpers/globals";
import { installBrowserSqliteWorker } from "../persistence/sqlite/__tests__/browser-worker-globals";
import {
  removeTempDirs,
  tempDir,
} from "../persistence/sqlite/__tests__/client-harness";
import { waitUntil } from "../persistence/sqlite/__tests__/worker-testkit";
import {
  AUTH_JWT_STORAGE_KEY,
  issueFakeToken,
  mapStorage,
} from "./fixtures/fakeAuthToken";

test("a detached reset reboot drains the parked entry only after resume hydration", async () => {
  const window = new EventTarget();
  const localStorage = mapStorage();
  localStorage.setItem(AUTH_JWT_STORAGE_KEY, issueFakeToken("userA"));
  const restore = replaceGlobals({ window, localStorage });
  const worker = installBrowserSqliteWorker(tempDir("sqlite-reset-resume-"));
  const { _reopenForTests, db } = await import("../persistence/db");
  await _reopenForTests({ indexedDB: new IDBFactory(), IDBKeyRange });
  const { makeDispatchBinding } = await import("../../lib/dispatch-binding");
  const { cacheStorage } = await import("../idb-cache");
  const { rebootPersistence, useInboxStore } = await import("../inboxStore");
  const { installAuthPrincipalBoundary } = await import("../principalBoundary");
  const { sqliteCachePhase } =
    await import("../persistence/sqlite/store-runtime");
  const stop = installAuthPrincipalBoundary();
  const state = () =>
    useInboxStore.getState() as ReturnType<typeof useInboxStore.getState> & {
      _setDispatch(fn: ReturnType<typeof makeDispatchBinding>): void;
      _setDispatchError(fn: (action: string, error: unknown) => void): void;
      _setOutboxPaused(paused: boolean): void;
      _drainOutbox(): void;
    };
  const complete = Promise.withResolvers<void>();
  const bootStarted = Promise.withResolvers<void>();
  const abortRead = Promise.withResolvers<void>();
  const originalRead = cacheStorage.loadCache;
  const originalPause = state()._setOutboxPaused;
  let paused = false;
  const pause = spyOn(state(), "_setOutboxPaused").mockImplementation(
    (next) => {
      paused = next;
      originalPause(next);
    },
  );
  const dispatched: unknown[][] = [];
  try {
    await rebootPersistence();
    state()._setOutboxPaused(true);
    state()._setDispatchError((action, error) => {
      throw new Error(action, { cause: error });
    });
    state()._setDispatch(
      makeDispatchBinding(async (request) => {
        dispatched.push(request.args);
        expect(state().clientStateInitialized).toBe(true);
        complete.resolve();
        return null;
      }),
    );
    state()._setOutboxPaused(false);
    await cacheStorage.enqueueDispatch({
      id: "parked",
      action: "stageExpandLeaf",
      args: ["resume"],
      patches: null,
      result: null,
      ts: Date.now(),
      accountId: "userA",
    });
    const read = spyOn(cacheStorage, "loadCache").mockImplementationOnce(
      async (...args) => {
        bootStarted.resolve();
        await abortRead.promise;
        return originalRead(...args);
      },
    );
    try {
      const purge = cacheStorage.purgeLocalCache({ reason: "reset" });
      await bootStarted.promise;
      window.dispatchEvent(new Event("pagehide"));
      await waitUntil(() => sqliteCachePhase() === "cold");
      abortRead.resolve();
      await purge;
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(paused).toBe(true);
      expect(state().clientStateInitialized).toBe(false);
      expect(dispatched).toEqual([]);
      expect((await db.dispatchOutbox.get("parked"))?.accountId).toBe("userA");
      state()._drainOutbox();
      window.dispatchEvent(new Event("pageshow"));
      await complete.promise;
      expect(dispatched).toEqual([["resume"]]);
      expect(paused).toBe(false);
    } finally {
      read.mockRestore();
    }
  } finally {
    abortRead.resolve();
    pause.mockRestore();
    stop();
    db.close();
    worker.restore();
    for (const sqlite of worker.databases) sqlite.close();
    removeTempDirs();
    restore();
  }
});
