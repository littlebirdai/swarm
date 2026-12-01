import { expect, spyOn, test } from "bun:test";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { runReconcileCrawl, type CrawlPage } from "../../hooks/reconcileCrawl";
import { replaceGlobals } from "../../test-helpers/globals";
import { makeDispatchBinding } from "../../lib/dispatch-binding";
import { installSignedInPrincipal } from "./fixtures/signedInPrincipal";
import { cacheStorage } from "../idb-cache";
import { rebootPersistence, useInboxStore } from "../inboxStore";
import { _reopenForTests, db } from "../persistence/db";
import { installAuthPrincipalBoundary } from "../principalBoundary";
import {
  sqliteCachePhase,
  sqliteGenerationRotated,
} from "../persistence/sqlite/store-runtime";
import { waitUntil } from "../persistence/sqlite/__tests__/worker-testkit";

test("a same-account SQLite reset holds a real parked dispatch until hydration settles", async () => {
  const restoreGlobals = replaceGlobals({ window: new EventTarget() });
  installSignedInPrincipal();
  await _reopenForTests({ indexedDB: new IDBFactory(), IDBKeyRange });
  const stop = installAuthPrincipalBoundary();
  const state = () =>
    useInboxStore.getState() as ReturnType<typeof useInboxStore.getState> & {
      _drainOutbox(): void;
      _isDispatchWired(): boolean;
      _setDispatch(fn: ReturnType<typeof makeDispatchBinding>): void;
      _setOutboxPaused(paused: boolean): void;
      _setDispatchError(fn: (action: string, error: unknown) => void): void;
    };
  const pauses: Array<{ phase: string; paused: boolean }> = [];
  const originalPause = state()._setOutboxPaused;
  const pause = spyOn(state(), "_setOutboxPaused").mockImplementation(
    (paused) => {
      pauses.push({ phase: sqliteCachePhase(), paused });
      originalPause(paused);
    },
  );
  const read = cacheStorage.loadCache;
  const remove = cacheStorage.removeDispatch;
  const retired = Promise.withResolvers<void>();
  const bootStarted = Promise.withResolvers<void>();
  const allowBoot = Promise.withResolvers<void>();
  const firstCrawl = Promise.withResolvers<CrawlPage>();
  const crawls: string[] = [];
  const sent: Array<{ args: unknown[]; initialized: boolean }> = [];
  const beginCrawl = (name: string, response: Promise<CrawlPage>) =>
    runReconcileCrawl({
      namespace: "reset-dispatch",
      wsKey: "userA",
      throttleMs: 60_000,
      pageDelayMs: 0,
      maxPages: 1,
      fetchPage: () => response,
      onPage: () => {
        crawls.push(name);
      },
      onComplete: () => {},
    });
  try {
    await rebootPersistence();
    state()._setDispatchError((action, error) => {
      throw new Error(action, { cause: error });
    });
    state()._setOutboxPaused(true);
    state()._setDispatch(
      makeDispatchBinding(async (request) => {
        sent.push({
          args: request.args,
          initialized: state().clientStateInitialized,
        });
        return null;
      }),
    );
    expect(state()._isDispatchWired()).toBe(true);
    state()._setOutboxPaused(false);
    await cacheStorage.enqueueDispatch({
      id: "parked",
      action: "stageExpandLeaf",
      patches: null,
      result: null,
      args: ["parked"],
      ts: Date.now(),
      accountId: "userA",
    });
    expect((await cacheStorage.loadOutbox()).map(({ id }) => id)).toEqual([
      "parked",
    ]);
    beginCrawl("stale", firstCrawl.promise);

    cacheStorage.loadCache = async (...args) => {
      bootStarted.resolve();
      await allowBoot.promise;
      return read(...args);
    };
    cacheStorage.removeDispatch = async (...args) => {
      await remove(...args);
      retired.resolve();
    };
    const purge = cacheStorage.purgeLocalCache({ reason: "reset" });
    await bootStarted.promise;
    expect(pauses.find(({ phase }) => phase === "purging")?.paused).toBe(true);
    expect(pauses.at(-1)?.paused).toBe(true);
    expect(state()._isDispatchWired()).toBe(true);
    state()._drainOutbox();
    await cacheStorage.flushPersistence();
    expect(sent).toEqual([]);

    const page = {
      rows: [{ _id: "after-reset" }],
      isDone: true,
      continueCursor: null,
    };
    beginCrawl("current", Promise.resolve(page));
    await waitUntil(() => crawls.length > 0);
    firstCrawl.resolve(page);
    expect(crawls).toEqual(["current"]);

    sqliteGenerationRotated();
    allowBoot.resolve();
    await purge;
    await waitUntil(() => sent.length > 0);
    expect(sent).toEqual([{ args: ["parked"], initialized: true }]);
    await retired.promise;
    expect(await cacheStorage.loadOutbox()).toEqual([]);
  } finally {
    cacheStorage.loadCache = read;
    cacheStorage.removeDispatch = remove;
    pause.mockRestore();
    allowBoot.resolve();
    firstCrawl.resolve({ rows: [], isDone: true, continueCursor: null });
    stop();
    db.close();
    restoreGlobals();
  }
});
