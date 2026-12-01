import { WEB_COLLECTION_ID_KINDS } from "../../clientSyncRegistry";
import { patchedIds } from "../../idb-collection-diff";
import type { JournalBridge } from "./journal-bridge";
import type { PendingWriteBatch } from "./patch-payload";
import { isProtectedRow, pendingRowKey } from "./protected-rows";
import type { ResetPreparation } from "./protocol";
import { encode } from "./schema";

export type ResetRows = Map<string, Map<string, unknown>>;

export async function prepareProtectedReset(
  principal: string,
  rows: ResetRows,
  batches: Array<PendingWriteBatch | null>,
  journal: JournalBridge,
): Promise<ResetPreparation> {
  const named = new Map<string, ResetPreparation["protectedRows"][number]>();
  const remember = (collection: string, id: string) => {
    if (WEB_COLLECTION_ID_KINDS.has(collection) && collection !== "removedRows")
      named.set(`${collection}:${id}`, { collection, id });
  };
  const locks = (keys: readonly string[]) => {
    for (const key of keys) {
      const separator = key.indexOf(":");
      if (separator > 0 && separator < key.length - 1)
        remember(key.slice(0, separator), key.slice(separator + 1));
    }
  };
  const pendingLocks = (pending: Record<string, { type?: string }> = {}) =>
    locks(
      Object.entries(pending).map(([key, value]) =>
        pendingRowKey(key, value.type),
      ),
    );
  for (const batch of batches) {
    if (batch?.principal !== principal) continue;
    pendingLocks(batch.state.pending);
    for (const collection of new Set(
      batch.patches.map(({ path }) => String(path[0])),
    )) {
      if (!WEB_COLLECTION_ID_KINDS.has(collection)) continue;
      const next = batch.state[collection] ?? {};
      const changes = patchedIds(batch.patches, collection);
      if (!changes) {
        const replacement = new Map<string, unknown>(Object.entries(next));
        for (const id of batch.evictions.get(collection) ?? []) {
          const previous = rows.get(collection)?.get(id);
          if (previous !== undefined && !replacement.has(id))
            replacement.set(id, previous);
        }
        rows.set(collection, replacement);
      } else {
        const merged = rows.get(collection) ?? new Map<string, unknown>();
        for (const id of changes) {
          if (Object.hasOwn(next, id)) merged.set(id, next[id]);
          else if (!batch.evictions.get(collection)?.has(id)) merged.delete(id);
        }
        rows.set(collection, merged);
      }
    }
  }
  locks(journal.retryProtectedKeys?.(principal) ?? []);
  const [outbox, pending] = await Promise.all([
    journal.loadOutbox(),
    journal.loadJournalKeys(["pending"], {}, principal),
  ]);
  pendingLocks(pending.pending);
  for (const entry of outbox) {
    if (entry.accountId !== principal) continue;
    locks(entry.pendingKeys ?? []);
    for (const lock of entry.locks ?? []) {
      if (lock.membership !== "exclude") remember(lock.storeKey, lock.recordId);
    }
    for (const patch of Array.isArray(entry.patches) ? entry.patches : []) {
      if (
        Array.isArray(patch?.path) &&
        patch.op !== "remove" &&
        patch.path.length > 1
      )
        remember(String(patch.path[0]), String(patch.path[1]));
    }
  }
  const names = new Set(named.keys());
  const capture: ResetPreparation["capture"] = [];
  for (const [collection, members] of rows) {
    for (const [id, row] of members) {
      if (row != null && isProtectedRow(collection, id, row, names)) {
        const timestamp = (row as { timestamp?: unknown }).timestamp;
        capture.push({
          collection,
          id,
          timestamp:
            typeof timestamp === "number" && Number.isFinite(timestamp)
              ? timestamp
              : null,
          value: encode(row, collection),
        });
      }
    }
  }
  return {
    capture,
    protectedRows: [...named.values()],
    convexCollections: [...WEB_COLLECTION_ID_KINDS]
      .filter(([, kind]) => kind === "convex")
      .map(([key]) => key),
  };
}

export function createResetCapture(options: {
  journal: JournalBridge;
  auth: { current(): string | null; epoch(): number };
  memory: Pick<
    import("./memory-fallback").MemoryCacheStorage,
    "captureRows" | "seedReset"
  >;
  pending(principal: string): Array<PendingWriteBatch | null>;
  readStore?(): Record<string, unknown> | undefined;
}) {
  type Request = import("./connection-machine").PurgeRequest;
  const prepared = new WeakMap<Request, Promise<ResetPreparation>>();
  let last: Request | undefined;
  return {
    start(request: Request) {
      last = request.kind === "reset" ? request : undefined;
      const principal = request.principal;
      if (!last || !principal || prepared.has(request)) return;
      const rows = options.memory.captureRows(principal);
      const store = options.readStore?.();
      if (
        store?.currentUser &&
        (store.currentUser as { _id?: string })._id === principal
      ) {
        for (const collection of WEB_COLLECTION_ID_KINDS.keys()) {
          const members = store[collection];
          if (!members || typeof members !== "object") continue;
          const merged = rows.get(collection) ?? new Map();
          for (const [id, row] of Object.entries(members)) merged.set(id, row);
          rows.set(collection, merged);
        }
      }
      const capture = prepareProtectedReset(
        principal,
        rows,
        options.pending(principal),
        options.journal,
      );
      prepared.set(request, capture);
      void capture.catch(() => {});
    },
    async prepare(request: Request) {
      return (
        prepared.get(request) ?? {
          convexCollections: [],
          protectedRows: [],
          capture: [],
        }
      );
    },
    clear() {
      last = undefined;
    },
    reseed(isCurrent: () => boolean) {
      const request = last;
      last = undefined;
      const principal = request?.principal;
      if (!request || !principal) return;
      const authEpoch = options.auth.epoch();
      void prepared.get(request)?.then(
        ({ capture }) => {
          if (
            isCurrent() &&
            options.auth.epoch() === authEpoch &&
            options.auth.current() === principal
          )
            options.memory.seedReset(principal, capture);
        },
        () => {},
      );
    },
  };
}
