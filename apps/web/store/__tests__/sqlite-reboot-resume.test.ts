import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import Dexie from "dexie";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { JSDOM } from "jsdom";
import { closeDomWindow } from "../../test-helpers/domGlobals";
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

const window = new EventTarget();
const dom = new JSDOM();
const { document } = dom.window;
let close: () => void;

beforeAll(async () => {
  const localStorage = mapStorage();
  localStorage.setItem(AUTH_JWT_STORAGE_KEY, issueFakeToken("userA"));
  const restore = replaceGlobals({ window, document, localStorage });
  const worker = installBrowserSqliteWorker(tempDir("sqlite-reset-resume-"));
  const { _reopenForTests, db } = await import("../persistence/db");
  await _reopenForTests({ indexedDB: new IDBFactory(), IDBKeyRange });
  close = () => {
    db.close();
    worker.restore();
    for (const sqlite of worker.databases) sqlite.close();
    removeTempDirs();
    restore();
    closeDomWindow(dom.window);
  };
});

afterAll(() => close?.());

test.each([
  {
    stage: "critical read",
    target: window,
    event: Event,
    hide: "pagehide",
    show: "pageshow",
  },
  {
    stage: "include-lock prune",
    target: document,
    event: dom.window.Event,
    hide: "freeze",
    show: "resume",
  },
])(
  "a reset interrupted during $stage drains the parked entry after resume",
  async ({ stage, target, event, hide, show }) => {
    const { db } = await import("../persistence/db");
    const hydration = await import("../persistence/hydration");
    const { makeDispatchBinding } = await import("../../lib/dispatch-binding");
    const { cacheStorage } = await import("../idb-cache");
    const { rebootPersistence, useInboxStore } = await import("../inboxStore");
    const { installAuthPrincipalBoundary } =
      await import("../principalBoundary");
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
    const bootStarted = Promise.withResolvers<void>();
    const abortRead = Promise.withResolvers<void>();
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
      const orphan = "tasks:optimistic";
      if (stage === "include-lock prune") {
        await db.pendingEntries.put({
          key: orphan,
          accountId: "userA",
          value: { type: "include", ts: Date.now(), value: null },
        });
      }
      const originalRead = cacheStorage.loadCache;
      const pending = db.pendingEntries;
      const originalBulkGet = pending.bulkGet;
      const read =
        stage === "critical read"
          ? spyOn(cacheStorage, "loadCache").mockImplementationOnce(
              async (...args) => {
                bootStarted.resolve();
                await abortRead.promise;
                return originalRead(...args);
              },
            )
          : spyOn(pending, "bulkGet").mockImplementationOnce((keys) => {
              const rows = originalBulkGet.call(pending, keys);
              bootStarted.resolve();
              return Dexie.waitFor(abortRead.promise).then(() => rows);
            });
      try {
        const purge = cacheStorage.purgeLocalCache({ reason: "reset" });
        await bootStarted.promise;
        const painted = stage === "include-lock prune";
        expect(state().clientStateInitialized).toBe(painted);
        if (painted) {
          expect(hydration._hydrating).toBe(false);
          expect(state().pending[orphan]?.type).toBe("include");
        }
        target.dispatchEvent(new event(hide));
        await waitUntil(() => sqliteCachePhase() === "cold");
        abortRead.resolve();
        await purge;
        await new Promise<void>((resolve) => setImmediate(resolve));

        expect(paused).toBe(true);
        expect(state().clientStateInitialized).toBe(painted);
        expect(dispatched).toEqual([]);
        expect((await db.dispatchOutbox.get("parked"))?.accountId).toBe(
          "userA",
        );
        state()._drainOutbox();
        target.dispatchEvent(new event(show));
        await waitUntil(() => dispatched.length > 0);
        expect(dispatched).toEqual([["resume"]]);
        expect(paused).toBe(false);
        await cacheStorage.flushPersistence();
        expect(await db.dispatchOutbox.get("parked")).toBeUndefined();
      } finally {
        read.mockRestore();
      }
    } finally {
      abortRead.resolve();
      pause.mockRestore();
      state()._setOutboxPaused = originalPause;
      stop();
    }
  },
);
