import { waitUntil } from "../../persistence/sqlite/__tests__/worker-testkit";
import type { CacheStorage } from "../../persistence/storage";
import { expect, spyOn, test } from "bun:test";
import type { JSDOM } from "jsdom";
import type { InboxStoreState } from "../../inboxStore";
import { initialScope } from "../../scope-sync-state";
import type { SyncReplicationStatus } from "../../sync-replication";
import { TEST_PRINCIPAL } from "./signedInPrincipal";

export function registerScopeBootTests({
  bootCache,
  seedCollection,
  readCollection,
  origWritePatches,
  domWindow,
  drainWrites,
  globals,
  holdHostLock,
  sessionId,
  startSyncReplication,
  state,
}: {
  bootCache: () => Promise<void>;
  seedCollection(
    key: string,
    rows: Array<{ _id: string } & Record<string, unknown>>,
  ): Promise<void>;
  readCollection(key: string): Promise<Record<string, any>>;
  origWritePatches: CacheStorage["writePatches"];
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
    const { cacheStorage } = await import("../../idb-cache");
    await cacheStorage.scopeStorage!.commit(
      {
        scope,
        mode: "revoked",
        cursor: null,
        tombstone: { teamId: "former-team", denyUntil: null },
        rows: [],
      },
      () => true,
      () => [],
      () => new Set(),
    );
    await origWritePatches(
      [
        {
          op: "replace",
          path: ["currentUser"],
          value: { _id: TEST_PRINCIPAL },
        },
      ],
      { currentUser: { _id: TEST_PRINCIPAL }, pending: {} },
    );
    await seedCollection("removedRows", [
      {
        _id: id,
        row: { _id: "closed" },
        scope: "project:open",
        at: Date.now(),
        mark: "deleted",
      },
    ]);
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
      expect((await readCollection("removedRows"))[id]).toBeUndefined();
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
    expect((await readCollection("sessions"))[row._id]).toBeUndefined();
  });

  test("SQLite rotation invalidates a backed cursor only in the window that can persist", async () => {
    const { cacheStorage } = await import("../../idb-cache");
    const { createCatchUpRunner } =
      await import("../../../hooks/use-sync-change-feed");
    const { stopSyncReplication, scopeWriterStatus } =
      await import("../../sync-replication");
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
      state().syncTable("currentUser", { _id: TEST_PRINCIPAL });
      startSyncReplication({ eligible: true, principalId: TEST_PRINCIPAL });
      await waitUntil(() => scopeWriterStatus(TEST_PRINCIPAL) === "owner");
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
      stopSyncReplication();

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
    const { createSqliteWorkerClient } =
      await import("../../persistence/sqlite/worker-client");
    const { clientOptions } =
      await import("../../persistence/sqlite/__tests__/client-harness");
    const { installAuthPrincipalBoundary } =
      await import("../../principalBoundary");
    const stopBoundary = installAuthPrincipalBoundary();
    const { sqliteFallbackToMemory } =
      await import("../../persistence/sqlite/store-runtime");
    const client = createSqliteWorkerClient(
      clientOptions("unused", {
        onFallbackToMemory: sqliteFallbackToMemory,
        opfsSupported: () => false,
      }),
    );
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
      await client.loadCache(["sessions"]);
      expect(close).toHaveBeenCalled();
      expect(state().scopeMachine[scope]).toMatchObject({
        state: "subscribing",
        attempt: null,
      });
      expect(state().scopeRecords.cursors[scope]?.position).toBe(7);
    } finally {
      globals.AbortController = controller;
      await client.close();
      stopBoundary();
      close.mockRestore();
    }
  });
}
