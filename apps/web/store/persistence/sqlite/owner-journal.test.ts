import { expect, test } from "bun:test";
import { IDBFactory } from "fake-indexeddb";
import { epoch, ownershipHarness, until } from "./__tests__/ownership-harness";
import { createOwnerJournal } from "./owner-journal";
import type { OwnerRecord } from "./epoch-ownership";

function result<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function journalFixture(onOutboxRow?: () => void) {
  const factory = new IDBFactory();
  const open = factory.open("journal", 1);
  open.onupgradeneeded = () => {
    const db = open.result;
    const meta = db.createObjectStore("meta", { keyPath: "key" });
    const outbox = db.createObjectStore("outbox", { keyPath: "id" });
    meta.put({ key: "cacheOwner", value: { principal: "A", accountEpoch: 4 } });
    meta.put({ key: "retry:A", accountId: "A" });
    meta.put({ key: "retry:B", accountId: "B" });
    outbox.put({ id: "a", accountId: "A" });
    outbox.put({ id: "b", accountId: "B" });
  };
  const db = await result(open);
  const journal = createOwnerJournal({
    open: async () => db,
    ownerStore: "meta",
    readOwnerKey: "cacheOwner",
    decodeOwner: (raw) =>
      (raw as { value?: OwnerRecord } | undefined)?.value ?? null,
    encodeOwner: (record) => ({ key: "cacheOwner", value: record }),
    journalStores: {
      meta: (value, key) =>
        String(key).startsWith("retry:")
          ? { accountId: (value as { accountId: string }).accountId, key }
          : null,
      outbox: (value, key) => {
        onOutboxRow?.();
        return { accountId: (value as { accountId: string }).accountId, key };
      },
    },
  });
  const keys = (table: string) =>
    result(db.transaction(table).objectStore(table).getAllKeys());
  return { db, journal, keys };
}

test("ownership transaction keeps this account's retries and outbox on reset", async () => {
  const { db, journal, keys } = await journalFixture();
  try {
    const signal = new AbortController().signal;
    const next = await journal.update(signal, (owner) => {
      expect(owner).toEqual({ principal: "A", accountEpoch: 4 });
      return {
        record: { principal: "A", accountEpoch: 5 },
        removeOtherAccounts: true,
      };
    });
    expect(next?.accountEpoch).toBe(5);
    expect(await keys("outbox")).toEqual(["a"]);
    expect(await keys("meta")).toEqual(["cacheOwner", "retry:A"]);
  } finally {
    db.close();
  }
});

test("cancellation at the journal recheck rolls back the owner update and every deletion", async () => {
  const { db, journal, keys } = await journalFixture();
  try {
    const attempt = new AbortController();
    const update = journal.update(attempt.signal, () => {
      attempt.abort(new Error("Stale owner attempt"));
      return {
        record: { principal: "B", accountEpoch: 5 },
        removeOtherAccounts: true,
      };
    });
    await expect(update).rejects.toThrow("Stale owner attempt");
    expect(await journal.read(new AbortController().signal)).toEqual({
      principal: "A",
      accountEpoch: 4,
    });
    expect(await keys("outbox")).toEqual(["a", "b"]);
    expect(await keys("meta")).toEqual(["cacheOwner", "retry:A", "retry:B"]);
  } finally {
    db.close();
  }
});

test.each(["pagehide", "close"] as const)(
  "%s during a purge aborts the IndexedDB transaction and preserves journal rows",
  async (event) => {
    const h = ownershipHarness();
    let detach: (() => void) | undefined;
    const { db, journal, keys } = await journalFixture(() => detach?.());
    const aborted = Promise.withResolvers<void>();
    db.addEventListener("abort", () => aborted.resolve());
    try {
      const source = epoch(1, 4);
      h.seed(null, source);
      const client = h.join("window", { journal });
      await client.ensureActiveEpoch();
      await until(() => client.holdsLock());
      detach = () => {
        detach = undefined;
        expect(client.snapshot()).toMatchObject({
          kind: "purging",
          phase: "locked",
        });
        void client[event]();
      };
      await client.purge({ kind: "reset", principal: "A" });
      expect(client.snapshot().kind).toBe(
        event === "pagehide" ? "cold" : "closed",
      );
      expect(await journal.read(new AbortController().signal)).toEqual({
        principal: "A",
        accountEpoch: 4,
      });
      expect(await keys("outbox")).toEqual(["a", "b"]);
      expect(await keys("meta")).toEqual(["cacheOwner", "retry:A", "retry:B"]);
      expect(h.published()).toEqual(source);
      await aborted.promise;
    } finally {
      h.close();
      db.close();
    }
  },
);
