import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { replaceGlobals } from "../../test-helpers/globals";
import { installBrowserSqliteWorker } from "../persistence/sqlite/__tests__/browser-worker-globals";
import { waitUntil } from "../persistence/sqlite/__tests__/worker-testkit";
import {
  AUTH_JWT_STORAGE_KEY,
  issueFakeToken,
  mapStorage,
} from "./fixtures/fakeAuthToken";

test("host transcript revocation removes the persisted messages and navigator rows", async () => {
  const directory = mkdtempSync(join(tmpdir(), "sqlite-cache-revocation-"));
  const localStorage = mapStorage();
  localStorage.setItem(AUTH_JWT_STORAGE_KEY, issueFakeToken("userA"));
  const restore = replaceGlobals({ window: new EventTarget(), localStorage });
  const worker = installBrowserSqliteWorker(directory);
  const { _reopenForTests, db } = await import("../persistence/db");
  const { cacheStorage } = await import("../idb-cache");
  const { __createInboxStoreForTests } = await import("../inboxStore");
  try {
    await _reopenForTests({ indexedDB: new IDBFactory(), IDBKeyRange });
    cacheStorage.setHydrating(false);
    const message = { _id: "message", timestamp: Date.now() };
    for (const id of ["revoked", "retained"]) {
      cacheStorage.writeConversationMessages(id, [message], {});
      cacheStorage.writeConversationUserMessages(id, [message]);
    }
    await cacheStorage.flushPersistence();
    expect(
      await cacheStorage.loadConversationMessages("revoked"),
    ).toMatchObject({
      messages: [message],
      userMessages: [message],
    });
    const sqlite = worker.databases[0];
    assert(sqlite, "revocation must exercise the SQLite worker");
    expect(
      sqlite.query<{ user_version: number }, []>("PRAGMA user_version").get()
        ?.user_version,
    ).toBeGreaterThan(117);
    const storedTranscripts = sqlite.query(
      "SELECT id FROM conversation_meta ORDER BY id",
    );
    expect(storedTranscripts.all()).toEqual([
      { id: "retained" },
      { id: "revoked" },
    ]);

    const store = __createInboxStoreForTests();
    store.setState({ syncRole: "host" });
    store.getState().dropCachedMessagesDurably("revoked");
    await waitUntil(() => storedTranscripts.all().length === 1);

    expect(await cacheStorage.loadConversationMessages("revoked")).toBeNull();
    expect(
      await cacheStorage.loadConversationMessages("retained"),
    ).toMatchObject({
      messages: [message],
      userMessages: [message],
    });
  } finally {
    db.close();
    worker.restore();
    restore();
    for (const sqlite of worker.databases) sqlite.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
