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
      [stale]: { _id: stale, home_scope: scope },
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
