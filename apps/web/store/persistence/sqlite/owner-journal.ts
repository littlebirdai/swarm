import type {
  CacheOwnerJournal,
  OwnerMutation,
  OwnerRecord,
} from "./epoch-ownership";

type JournalRow = { key: IDBValidKey; accountId: string | null };

type OwnerJournalSchema = {
  open(): Promise<IDBDatabase>;
  ownerStore: string;
  readOwnerKey: IDBValidKey;
  decodeOwner(value: unknown): OwnerRecord | null;
  encodeOwner(record: OwnerRecord): unknown;
  journalStores: Record<
    string,
    (
      value: unknown,
      key: IDBValidKey,
      previousOwner: OwnerRecord | null,
    ) => JournalRow | null
  >;
};

export function createOwnerJournal(
  schema: OwnerJournalSchema,
): CacheOwnerJournal {
  const { ownerStore, readOwnerKey, decodeOwner, encodeOwner, journalStores } =
    schema;
  async function transaction(
    signal: AbortSignal,
    decide?: (owner: OwnerRecord | null) => OwnerMutation | null,
  ): Promise<OwnerRecord | null> {
    signal.throwIfAborted();
    const db = await schema.open();
    signal.throwIfAborted();
    const names = decide
      ? [...new Set([ownerStore, ...Object.keys(journalStores)])]
      : [ownerStore];
    return new Promise((resolve, reject) => {
      const tx = db.transaction(names, decide ? "readwrite" : "readonly");
      let owner: OwnerRecord | null = null;
      let failure: unknown;
      const abort = () => {
        try {
          tx.abort();
        } catch {}
      };
      const fail = (error: unknown) => {
        failure = error;
        abort();
      };
      const finish = () => signal.removeEventListener("abort", abort);
      signal.addEventListener("abort", abort, { once: true });
      tx.onabort = () => {
        finish();
        reject(
          failure ??
            signal.reason ??
            tx.error ??
            new Error("Owner transaction aborted"),
        );
      };
      tx.oncomplete = () => {
        finish();
        resolve(owner);
      };
      const table = tx.objectStore(ownerStore);
      const request = table.get(readOwnerKey);
      request.onsuccess = () => {
        try {
          owner = decodeOwner(request.result);
          if (!decide) return;
          const rows: { store: IDBObjectStore; row: JournalRow }[] = [];
          const scans = Object.entries(journalStores);
          let remaining = scans.length;
          const update = () => {
            signal.throwIfAborted();
            const mutation = decide(owner);
            signal.throwIfAborted();
            if (!mutation) return;
            owner = mutation.record;
            table.put(encodeOwner(owner));
            if (!mutation.removeOtherAccounts) return;
            for (const { store, row } of rows)
              if (owner.principal === null || row.accountId !== owner.principal)
                store.delete(row.key);
          };
          if (!remaining) update();
          for (const [name, decodeRow] of scans) {
            const store = tx.objectStore(name);
            const scan = store.openCursor();
            scan.onsuccess = () => {
              try {
                const cursor = scan.result;
                if (cursor) {
                  const row = decodeRow(cursor.value, cursor.primaryKey, owner);
                  if (row) rows.push({ store, row });
                  cursor.continue();
                } else if (--remaining === 0) update();
              } catch (error) {
                fail(error);
              }
            };
          }
        } catch (error) {
          fail(error);
        }
      };
    });
  }

  return {
    read: (signal) => transaction(signal),
    update: (signal, decide) => transaction(signal, decide),
  };
}
