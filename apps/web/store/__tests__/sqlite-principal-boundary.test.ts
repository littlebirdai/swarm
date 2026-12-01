import { expect, spyOn, test } from "bun:test";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { replaceGlobals } from "../../test-helpers/globals";
import { authPrincipal } from "../../lib/authPrincipal";
import { cacheStorage } from "../idb-cache";
import { rebootPersistence, useInboxStore } from "../inboxStore";
import { _reopenForTests, db } from "../persistence/db";
import { waitUntil } from "../persistence/sqlite/__tests__/worker-testkit";
import {
  sqliteAccountCleared,
  sqliteCachePhase,
  sqliteConnectionChanged,
} from "../persistence/sqlite/store-runtime";
import {
  installAuthPrincipalBoundary,
  onAuthPrincipalChange,
} from "../principalBoundary";
import { installSignedInPrincipal } from "./fixtures/signedInPrincipal";

test("an own account switch from cold reboots once", async () => {
  const restore = replaceGlobals({ window: new EventTarget() });
  installSignedInPrincipal("userB");
  authPrincipal.check();
  await _reopenForTests({ indexedDB: new IDBFactory(), IDBKeyRange });
  const stop = installAuthPrincipalBoundary();
  const paint = spyOn(cacheStorage, "loadPaintCache");
  try {
    expect(sqliteCachePhase()).toBe("cold");
    onAuthPrincipalChange({
      source: "own",
      previous: "userA",
      next: "userB",
      epoch: authPrincipal.epoch(),
    });
    await waitUntil(() => useInboxStore.getState().clientStateInitialized);
    await cacheStorage.flushPersistence();
    expect(paint).toHaveBeenCalledTimes(1);
  } finally {
    paint.mockRestore();
    stop();
    db.close();
    restore();
  }
});

test("an account clear arriving after the terminal state still reboots", async () => {
  const restore = replaceGlobals({ window: new EventTarget() });
  await _reopenForTests({ indexedDB: new IDBFactory(), IDBKeyRange });
  const stop = installAuthPrincipalBoundary();
  const paint = spyOn(cacheStorage, "loadPaintCache");
  try {
    sqliteConnectionChanged({
      kind: "memoryOnly",
      reason: "opfs",
      attachedAccount: null,
      unhealthy: 0,
      clearPending: false,
    });
    sqliteAccountCleared(true);
    await waitUntil(
      () =>
        useInboxStore.getState().clientStateInitialized &&
        paint.mock.calls.length > 0,
    );
    expect(paint).toHaveBeenCalledTimes(1);
  } finally {
    paint.mockRestore();
    stop();
    db.close();
    restore();
  }
});

test("signed out unpauses even when an account clear was waiting for boot", async () => {
  const stop = installAuthPrincipalBoundary();
  const runtime = useInboxStore.getState() as ReturnType<
    typeof useInboxStore.getState
  > & {
    _setOutboxPaused(value: boolean): void;
  };
  const pause = spyOn(runtime, "_setOutboxPaused");
  const base = {
    attachedAccount: null,
    unhealthy: 0,
    clearPending: false,
  } as const;
  try {
    sqliteConnectionChanged({ ...base, kind: "cold" });
    sqliteAccountCleared(false);
    expect(pause).toHaveBeenLastCalledWith(true);
    sqliteConnectionChanged({ ...base, kind: "signedOut" });
    sqliteAccountCleared(false);
    expect(pause).toHaveBeenLastCalledWith(false);
  } finally {
    pause.mockRestore();
    stop();
  }
});

test.each(["before boot", "before completion"] as const)(
  "a reset waits to reboot and drain if the connection leaves service %s",
  async (stage) => {
    const restore = replaceGlobals({ window: new EventTarget() });
    await _reopenForTests({ indexedDB: new IDBFactory(), IDBKeyRange });
    await rebootPersistence();
    const stop = installAuthPrincipalBoundary();
    const base = {
      attachedAccount: null,
      unhealthy: 0,
      clearPending: false,
    } as const;
    const available = { ...base, kind: "memoryOnly", reason: "opfs" } as const;
    const cold = { ...base, kind: "cold" } as const;
    const runtime = useInboxStore.getState() as ReturnType<
      typeof useInboxStore.getState
    > & {
      _setOutboxPaused(value: boolean): void;
      _drainOutbox(): void;
    };
    const pause = spyOn(runtime, "_setOutboxPaused");
    const drain = spyOn(runtime, "_drainOutbox");
    const paint = spyOn(cacheStorage, "loadPaintCache");
    const setHydrating = cacheStorage.setHydrating;
    const bootTail = Promise.withResolvers<void>();
    const hydrating = spyOn(cacheStorage, "setHydrating").mockImplementation(
      (value) => {
        setHydrating(value);
        if (
          !value &&
          stage === "before completion" &&
          sqliteCachePhase() !== "cold"
        ) {
          sqliteConnectionChanged(cold);
          bootTail.resolve();
        }
      },
    );
    try {
      sqliteConnectionChanged(available);
      sqliteAccountCleared(true);
      if (stage === "before boot") sqliteConnectionChanged(cold);
      else await bootTail.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(paint).toHaveBeenCalledTimes(stage === "before boot" ? 0 : 1);
      expect(pause).toHaveBeenLastCalledWith(true);
      expect(drain).not.toHaveBeenCalled();
      hydrating.mockRestore();

      sqliteConnectionChanged(available);
      await waitUntil(() => drain.mock.calls.length === 1);
      expect(pause).toHaveBeenLastCalledWith(false);
      expect(paint).toHaveBeenCalledTimes(stage === "before boot" ? 1 : 2);
    } finally {
      hydrating.mockRestore();
      paint.mockRestore();
      pause.mockRestore();
      drain.mockRestore();
      stop();
      db.close();
      restore();
    }
  },
);
