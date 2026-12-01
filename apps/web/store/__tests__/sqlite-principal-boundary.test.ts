import { expect, spyOn, test } from "bun:test";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { replaceGlobals } from "../../test-helpers/globals";
import { authPrincipal } from "../../lib/authPrincipal";
import { cacheStorage } from "../idb-cache";
import { useInboxStore } from "../inboxStore";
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
