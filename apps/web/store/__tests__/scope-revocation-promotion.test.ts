import {
  clearAuthorizedDeletes,
  deleteAllowed,
  noteAuthorizedDeletes,
} from "../idb-collection-diff";

import { promoteScopeReplica } from "../scope-replication-lifecycle";
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { PlatformStoreInternals } from "@platform/engine";
import { useInboxStore } from "../inboxStore";
import { scopeRecordFixture } from "../../test-helpers/scope-replay-fixtures";
import { createSqliteWorkerClient } from "../persistence/sqlite/worker-client";
import {
  clientOptions,
  removeTempDirs,
  tempDir,
} from "../persistence/sqlite/__tests__/client-harness";
import {
  createDiskWorkerSpawner,
  createFakeJournal,
} from "../persistence/sqlite/__tests__/worker-testkit";
import { epochId } from "../persistence/sqlite/protocol";
import { initialScope } from "../scope-sync-state";
import { TEST_PRINCIPAL } from "./fixtures/signedInPrincipal";

const scope = "project:project1";
const revokedScope = "dir:team2";
const retained = "a".repeat(32);
const stale = "b".repeat(32);
const diskOnly = "c".repeat(32);
const revoked = "d".repeat(32);
const state = () =>
  useInboxStore.getState() as ReturnType<typeof useInboxStore.getState> &
    PlatformStoreInternals;

let client: ReturnType<typeof createSqliteWorkerClient>;
let disk: ReturnType<typeof createDiskWorkerSpawner>;

beforeEach(async () => {
  const dir = tempDir("scope-promote-");
  const journal = createFakeJournal();
  journal.loadOutboxStrict = journal.loadOutbox;
  const options = clientOptions(dir, { journal });
  disk = createDiskWorkerSpawner(dir, options.channelTransport);
  client = createSqliteWorkerClient({ ...options, spawnWorker: disk.spawner });
  await client.loadCache(["tasks"]);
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

afterEach(async () => {
  await client.close();
  removeTempDirs();
});

function seedRows(
  collection: string,
  rows: ({ _id: string } & Record<string, unknown>)[],
) {
  const insert = disk.openDbs[0]!.query(
    "INSERT INTO collection_rows VALUES (?, ?, NULL, ?)",
  );
  for (const row of rows) insert.run(collection, row._id, JSON.stringify(row));
}

function seedMeta(key: string, value: unknown) {
  disk.openDbs[0]!.query("INSERT INTO meta VALUES (?, ?)").run(
    key,
    JSON.stringify(value),
  );
}

function rowsOnDisk(collection: string) {
  return disk.openDbs[0]!.query<{ value: string }, [string]>(
    "SELECT value FROM collection_rows WHERE collection = ? ORDER BY id",
  )
    .all(collection)
    .map(({ value }) => JSON.parse(value));
}

const loadScopeReplica = (current: () => boolean) =>
  client.scopeStorage!.loadReplica(current);
const writeScopeCommit = (
  ...args: Parameters<NonNullable<typeof client.scopeStorage>["commit"]>
) => client.scopeStorage!.commit(...args);

test("promotion uses disk cursors and applies a persisted tombstone before admitting rows", async () => {
  seedMeta("synclog:v1:" + scope, {
    position: 8,
    v: 1,
    generationId: epochId(client.currentEpoch()!),
  });
  seedMeta("scopeTombstones", {
    [revokedScope]: { teamId: "team2", denyUntil: 50 },
  });
  seedRows("tasks", [
    { _id: diskOnly, home_scope: scope, short_id: "ct-1" },
    { _id: revoked, workspace: "team:team2", short_id: "ct-2" },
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
      [revoked]: { _id: revoked, workspace: "team:team2", short_id: "ct-2" },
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
    [scope]: {
      position: 8,
      v: 1,
      generationId: epochId(client.currentEpoch()!),
    },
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
  expect(
    rowsOnDisk("tasks").find((row) => row._id === retained),
  ).toBeUndefined();
});

test("a revocation removes matching disk-only detail rows and every window's mark", async () => {
  seedRows("docDetails", [
    { _id: revoked, workspace: "team:team2", short_id: "ct-2" },
    { _id: retained, workspace: "team:team1" },
  ]);
  seedRows("removedRows", [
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
  expect(
    rowsOnDisk("docDetails").find((row) => row._id === revoked),
  ).toBeUndefined();
  expect(
    rowsOnDisk("docDetails").find((row) => row._id === retained),
  ).toBeDefined();
  expect(rowsOnDisk("removedRows")).toEqual([
    { _id: "window2:docs:" + retained, scope },
  ]);
});

test("promotion retries a rotated generation and a failed strict outbox read before adopting", async () => {
  seedRows("tasks", [{ _id: diskOnly, home_scope: scope, short_id: "ct-1" }]);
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

test("SQLite erases legacy team cursors while reading current scope records", async () => {
  const generationId = epochId(client.currentEpoch()!);
  const retired = "synclog:v1:team:legacy";
  const current = "synclog:v1:dir:active";
  seedMeta(retired, { position: 7, v: 1, generationId });
  seedMeta(current, { position: 8, v: 1, generationId });
  expect((await client.scopeStorage!.loadRecords(() => true)).cursors).toEqual({
    "dir:active": expect.objectContaining({ position: 8, v: 1 }),
  });
  const meta = disk.openDbs[0]!.query("SELECT key FROM meta WHERE key = ?");
  expect(meta.get(retired)).toBeNull();
  expect(meta.get(current)).toBeDefined();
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
