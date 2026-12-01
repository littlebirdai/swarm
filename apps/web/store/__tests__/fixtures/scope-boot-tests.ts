import { expect, spyOn, test } from "bun:test";
import type { JSDOM } from "jsdom";
import type { InboxStoreState } from "../../inboxStore";
import { initialScope } from "../../scope-sync-state";
import type { SyncReplicationStatus } from "../../sync-replication";
import { TEST_PRINCIPAL } from "./signedInPrincipal";

export function registerScopeBootTests({
  bootCache,
  db,
  COLLECTION_TABLES,
  domWindow,
  drainWrites,
  globals,
  holdHostLock,
  sessionId,
  startSyncReplication,
  state,
}: {
  bootCache: () => Promise<void>;
  db: typeof import("../../persistence/db").db;
  COLLECTION_TABLES: typeof import("../../persistence/db").COLLECTION_TABLES;
  domWindow: JSDOM["window"];
  drainWrites: () => Promise<void>;
  globals: Record<string, unknown>;
  holdHostLock: () => () => void;
  sessionId: (id: number) => string;
  startSyncReplication: typeof import("../../sync-replication").startSyncReplication;
  state: () => InboxStoreState;
}) {
  test("boot installs the disk tombstone before applying critical cache keys and removes closed marks", async () => {
    const { removedRowsWindowId } = await import("../../removed-rows");
    const scope = "dir:former-team";
    const id = `${removedRowsWindowId()}:tasks:closed`;
    await db.meta.put({
      key: "scopeTombstones",
      value: { [scope]: { teamId: "former-team", denyUntil: null } },
    });
    await COLLECTION_TABLES.removedRows.put({
      _id: id,
      row: { _id: "closed" },
      scope: "project:open",
      at: Date.now(),
      mark: "deleted",
    });
    const states: (boolean | undefined)[] = [];
    const { useInboxStore } = await import("../../inboxStore");
    const off = useInboxStore.subscribe((next, previous) => {
      if (next.currentUser && !previous.currentUser)
        states.push(next.scopeMachine[scope]?.tombstoned);
    });
    try {
      await bootCache();
      expect(states).toEqual([true]);
      expect(state().removedRows[id]).toBeUndefined();
      await drainWrites();
      expect(await COLLECTION_TABLES.removedRows.get(id)).toBeUndefined();
    } finally {
      off();
    }
  });

  test("the pre-election writer leaves scope collection rows off disk", async () => {
    const { replicationPersistence } = await import("../../storage-transport");
    const row = {
      _id: sessionId(101),
      title: "Available only in this window",
      updated_at: Date.now(),
    };
    const local = { sessions: { [row._id]: row }, pending: {} };
    const writer = replicationPersistence(() => local);
    await writer.bootWrite(
      [{ op: "add", path: ["sessions", row._id], value: row }],
      local,
    );
    writer.persistSkipped();
    await drainWrites();
    expect(await COLLECTION_TABLES.sessions.get(row._id)).toBeUndefined();
  });

  test("SQLite rotation invalidates a backed cursor only in the window that can persist", async () => {
    const { cacheStorage } = await import("../../idb-cache");
    const { createCatchUpRunner } =
      await import("../../../hooks/use-sync-change-feed");
    const scope = `user:${TEST_PRINCIPAL}`;
    const scopeStorage = cacheStorage.scopeStorage!;
    const original = scopeStorage.onRotation;
    let rotate: (() => void) | undefined;
    scopeStorage.onRotation = (callback) => {
      rotate = callback;
      return () => {};
    };
    const makeRunner = () => createCatchUpRunner({});
    const owner = makeRunner();
    let solo: ReturnType<typeof makeRunner> | undefined;
    try {
      await bootCache();
      const seed = () =>
        state().restoreScopeReplay(
          {
            cursors: { [scope]: { position: 7, v: 1 } },
            deferred: {},
          },
          { [scope]: { ...initialScope, state: "subscribing" } },
        );
      seed();
      owner.releaseProtectedRows();
      expect(rotate).toBeDefined();
      rotate!();
      expect(state().scopeRecords.cursors[scope]).toBeUndefined();
      owner.cancel();

      holdHostLock();
      startSyncReplication({ eligible: true, principalId: TEST_PRINCIPAL });
      seed();
      solo = makeRunner();
      solo.releaseProtectedRows();
      expect(rotate).toBeDefined();
      rotate!();
      expect(state().scopeRecords.cursors[scope]?.position).toBe(7);
    } finally {
      owner.cancel();
      solo?.cancel();
      scopeStorage.onRotation = original;
    }
  });

  test("the SQLite memory fallback stops the account's replication", async () => {
    await bootCache();
    holdHostLock();
    startSyncReplication({ eligible: true, principalId: TEST_PRINCIPAL });
    const close = spyOn(BroadcastChannel.prototype, "close");
    const { getSqliteCacheStorage } =
      await import("../../persistence/sqlite/storage");
    const scope = `user:${TEST_PRINCIPAL}`;
    state().restoreScopeReplay(
      { cursors: { [scope]: { position: 7, v: 1 } }, deferred: {} },
      {
        [scope]: {
          ...initialScope,
          state: "refilling",
          attempt: "1.1",
          request: { kind: "page", after: null },
        },
      },
    );
    const holdsReplication = () => {
      const transport = (
        domWindow as Window & {
          __syncReplication?: () => SyncReplicationStatus;
        }
      ).__syncReplication;
      return transport?.().principalId;
    };
    expect(holdsReplication()).toBe(TEST_PRINCIPAL);
    const controller = globals.AbortController;
    globals.AbortController = domWindow.AbortController;
    try {
      await getSqliteCacheStorage().loadCache(["sessions"]);
      expect(close).toHaveBeenCalled();
      expect(state().scopeMachine[scope]).toMatchObject({
        state: "subscribing",
        attempt: null,
      });
      expect(state().scopeRecords.cursors[scope]?.position).toBe(7);
    } finally {
      globals.AbortController = controller;
      close.mockRestore();
    }
  });
}
