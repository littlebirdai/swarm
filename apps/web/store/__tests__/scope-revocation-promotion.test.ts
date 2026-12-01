import {
  clearAuthorizedDeletes,
  deleteAllowed,
  noteAuthorizedDeletes,
} from "../idb-collection-diff";

import { promoteScopeReplica } from "../scope-replication-lifecycle";
import { beforeEach, expect, test } from "bun:test";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import type { PlatformStoreInternals } from "@platform/engine";
import { authPrincipal } from "../../lib/authPrincipal";
import { useInboxStore } from "../inboxStore";
import { scopeRecordFixture } from "../../test-helpers/scope-replay-fixtures";
import { COLLECTION_TABLES, db, _reopenForTests } from "../persistence/db";
import {
  loadScopeReplica,
  writeScopeCommit,
} from "../persistence/dexie-scope-commit";
import { initialScope } from "../scope-sync-state";
import {
  installSignedInPrincipal,
  TEST_PRINCIPAL,
} from "./fixtures/signedInPrincipal";

const scope = "project:project1";
const revokedScope = "dir:team2";
const retained = "a".repeat(32);
const stale = "b".repeat(32);
const diskOnly = "c".repeat(32);
const revoked = "d".repeat(32);
const state = () =>
  useInboxStore.getState() as ReturnType<typeof useInboxStore.getState> &
    PlatformStoreInternals;

beforeEach(async () => {
  installSignedInPrincipal();
  authPrincipal.check();
  await _reopenForTests({ indexedDB: new IDBFactory(), IDBKeyRange });
  state()._setOutbox(null, null, null);
  state()._setIDBWrite(null);
  await state()._seedOutboxProtection?.(async () => []);
  useInboxStore.setState({
    currentUser: { _id: TEST_PRINCIPAL },
    clientStateInitialized: true,
    scopeMachine: {},
    scopeRecords: scopeRecordFixture({}),
    tasks: {},
    docs: {},
    docDetails: {},
    taskComments: {},
    removedRows: {},
    scopeViewTargets: {},
    pending: {},
  } as any);
});

test("promotion uses disk cursors and applies a persisted tombstone before admitting rows", async () => {
  await db.meta.bulkPut([
    { key: "synclog:v1:" + scope, value: { position: 8, v: 1 } },
    {
      key: "scopeTombstones",
      value: { [revokedScope]: { teamId: "team2", denyUntil: 50 } },
    },
  ]);
  await COLLECTION_TABLES.tasks.bulkPut([
    { _id: diskOnly, home_scope: scope },
    { _id: revoked, workspace: "team:team2" },
  ]);
  useInboxStore.setState({
    scopeMachine: {
      [scope]: { ...initialScope, state: "live", teamId: "team1" },
      [revokedScope]: { ...initialScope, state: "live", teamId: "team2" },
    },
    scopeRecords: scopeRecordFixture({
      [scope]: { position: 10, v: 1 },
      [revokedScope]: { position: 15, v: 1 },
    }),
    tasks: {
      [retained]: { _id: retained, home_scope: scope, title: "Offline edit" },
      [stale]: { _id: stale, home_scope: "project:evicted" },
      [revoked]: { _id: revoked, workspace: "team:team2" },
    },
    pending: {
      [`tasks:${retained}:title`]: {
        type: "field",
        value: "Offline edit",
        ts: 1,
      },
    },
  } as any);
  state().adoptScopeReplica(await loadScopeReplica(() => true));

  expect(state().scopeRecords.cursors).toEqual({
    [scope]: { position: 8, v: 1 },
  });
  expect(state().scopeMachine[revokedScope]).toMatchObject({
    state: "revoked",
    teamId: "team2",
    denyUntil: 50,
    tombstoned: true,
  });
  expect(state().tasks[stale]).toBeUndefined();
  expect(state().tasks[revoked]).toBeUndefined();
  expect(state().tasks[retained]?.title).toBe("Offline edit");
  expect(state().tasks[diskOnly]).toBeDefined();
  expect(state().scopeRecords.deferred[`tasks:${retained}`]?.scope).toBe(scope);
  expect(await COLLECTION_TABLES.tasks.get(retained)).toBeUndefined();
});

test("a revocation removes matching disk-only detail rows and every window's mark", async () => {
  await COLLECTION_TABLES.docDetails.bulkPut([
    { _id: revoked, workspace: "team:team2" },
    { _id: retained, workspace: "team:team1" },
  ]);
  await COLLECTION_TABLES.removedRows.bulkPut([
    { _id: "window1:docs:" + revoked, scope: revokedScope },
    { _id: "window2:docs:" + revoked, scope: revokedScope },
    { _id: "window2:docs:" + retained, scope },
  ]);
  await writeScopeCommit(
    {
      scope: revokedScope,
      mode: "revoked",
      cursor: null,
      tombstone: { teamId: "team2", denyUntil: 50 },
      claims: { viewer: TEST_PRINCIPAL, subscribed: [] },
      rows: [],
    },
    () => true,
    () => [],
    () => new Set(),
  );
  expect(await COLLECTION_TABLES.docDetails.get(revoked)).toBeUndefined();
  expect(await COLLECTION_TABLES.docDetails.get(retained)).toBeDefined();
  expect(await COLLECTION_TABLES.removedRows.toArray()).toEqual([
    { _id: "window2:docs:" + retained, scope },
  ]);
});

test("promotion retries a rotated generation and a failed strict outbox read before adopting", async () => {
  await COLLECTION_TABLES.tasks.put({ _id: diskOnly, home_scope: scope });
  let generation = 0;
  let attempts = 0;
  let retries = 0;
  let finished = 0;
  const opts = {
    principal: TEST_PRINCIPAL,
    current: () => true,
    finish() {
      finished++;
    },
    retry() {
      retries++;
    },
  };
  const storage = {
    available: () => true,
    async loadScopeReplica(current: () => boolean) {
      const readGeneration = generation;
      return {
        ...(await loadScopeReplica(current)),
        generationCurrent: () => readGeneration === generation,
      };
    },
    async loadOutboxStrict() {
      attempts++;
      if (attempts === 1) generation++;
      if (attempts === 2) throw new Error("outbox temporarily unreadable");
      return [];
    },
  };

  await promoteScopeReplica(opts, storage);
  expect(retries).toBe(1);
  expect(finished).toBe(0);
  expect(state().tasks[diskOnly]).toBeUndefined();
  await promoteScopeReplica(opts, storage);
  expect(retries).toBe(2);
  expect(finished).toBe(0);
  expect(state().tasks[diskOnly]).toBeUndefined();
  await promoteScopeReplica(opts, storage);
  expect(retries).toBe(2);
  expect(finished).toBe(1);
  expect(state().tasks[diskOnly]).toBeDefined();
});

test("an authorized delete reaches disk once and does not authorize a later removal", () => {
  const id = "e".repeat(32);
  expect(deleteAllowed("tasks", id, {})).toBe(false);
  noteAuthorizedDeletes("tasks", [id]);
  expect(deleteAllowed("tasks", id, {})).toBe(true);
  clearAuthorizedDeletes("tasks", [id]);
  expect(deleteAllowed("tasks", id, {})).toBe(false);
});

test("Dexie erases legacy team cursors while reading current scope records", async () => {
  const { loadScopeRecords } =
    await import("../persistence/dexie-scope-commit");
  const retired = "synclog:v1:team:legacy";
  const current = "synclog:v1:dir:active";
  await db.meta.bulkPut([
    { key: retired, value: { position: 7, v: 1 } },
    { key: current, value: { position: 8, v: 1 } },
  ]);
  expect((await loadScopeRecords(() => true)).cursors).toEqual({
    "dir:active": { position: 8, v: 1 },
  });
  expect(await db.meta.get(retired)).toBeUndefined();
  expect(await db.meta.get(current)).toBeDefined();
});

test("promotion without a viewer cannot match a fabricated user scope", () => {
  useInboxStore.setState({ currentUser: null } as any);
  const id = "f".repeat(32);
  state().adoptScopeReplica({
    records: {
      cursors: {},
      deferred: {},
      tombstones: { "user:undefined": { teamId: null, denyUntil: null } },
    },
    rows: { sessions: { [id]: { _id: id, owned_by_me: true } } },
  });
  expect(state().sessions[id]).toBeDefined();
});
