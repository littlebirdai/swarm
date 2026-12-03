import { afterAll, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Patch } from "mutative";
import {
  AUTH_JWT_STORAGE_KEY,
  issueFakeToken,
  mapStorage,
} from "../../__tests__/fixtures/fakeAuthToken";
import { createSqliteCache } from "./cache-storage";

const keptId = "a".repeat(32);
const droppedId = "b".repeat(32);
const patch = (...path: string[]): Patch => ({
  op: "replace",
  path,
  value: null,
});
const originalStorage = "localStorage" in globalThis;
if (!originalStorage) (globalThis as any).localStorage = mapStorage();
const originalToken = localStorage.getItem(AUTH_JWT_STORAGE_KEY);
localStorage.setItem(AUTH_JWT_STORAGE_KEY, issueFakeToken("userA"));
const { _resetSnapshotLedger, hasSnapshotDrops } =
  await import("../../idb-collection-diff");
const { authPrincipal } = await import("../../../lib/authPrincipal");

beforeEach(() => {
  authPrincipal.check();
  _resetSnapshotLedger();
});
afterAll(() => {
  if (originalToken === null) localStorage.removeItem(AUTH_JWT_STORAGE_KEY);
  else localStorage.setItem(AUTH_JWT_STORAGE_KEY, originalToken);
  if (!originalStorage) localStorage.clear();
});

test("a worker flush spends the snapshot drops its batch carries without the worker ledger", async () => {
  const db = new Database(":memory:");
  const store = createSqliteCache(db, authPrincipal);
  try {
    await store.loadCache(["sessions"]);
    const dropped = { _id: droppedId, updated_at: Date.now() };
    const kept = { _id: keptId, updated_at: Date.now() };
    store.writePatches([patch("sessions")], {
      sessions: { [droppedId]: dropped },
    });
    await store.flushPersistence();
    store.flushBatch({
      patches: [patch("sessions", keptId)],
      state: { sessions: { [keptId]: kept } },
      snapshotDrops: { sessions: [droppedId] },
    });
    await store.flushPersistence();
    expect(hasSnapshotDrops("sessions")).toBe(false);
    expect(await store.loadCache(["sessions"])).toEqual({
      sessions: { [keptId]: kept },
    });
  } finally {
    await store.purgeLocalCache();
    db.close();
  }
});
