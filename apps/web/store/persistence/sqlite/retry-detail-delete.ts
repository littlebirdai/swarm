import { findArchiveRestores } from "./doc-detail-archives";
import type { createEpochRequests } from "./epoch-requests";
import type { JournalBridge } from "./journal-bridge";
import type { MemoryCacheStorage } from "./memory-fallback";
import { dropBatchDocDetails } from "./patch-payload";
import type { WriteBuffer } from "./write-buffer";
import { accountKeyOf } from "./cursor-backing";
import { sameEpoch, type CacheEpoch } from "./protocol";
import { WorkerRpcError } from "./rpc-channel";
import type { WorkerConnection } from "./worker-connection";

async function retryDetailDelete(
  initialEpoch: CacheEpoch,
  options: {
    connection: WorkerConnection;
    stillCurrent(): boolean;
    waitForChange(): Promise<void>;
    apply(epoch: CacheEpoch): Promise<string[]>;
    onFailure(epoch: CacheEpoch, error: WorkerRpcError): void;
  },
): Promise<string[]> {
  let epoch = initialEpoch;
  while (options.stillCurrent()) {
    try {
      return await options.apply(epoch);
    } catch (error) {
      if (!(error instanceof WorkerRpcError)) return [];
      options.onFailure(epoch, error);
      while (options.stillCurrent()) {
        const status = options.connection.snapshot();
        if (status.kind === "memoryOnly") break;
        if (status.kind === "ready") {
          if (
            sameEpoch(status.epoch, epoch) ||
            accountKeyOf(status.epoch) !== accountKeyOf(epoch)
          )
            return [];
          epoch = status.epoch;
          break;
        }
        if (
          status.kind !== "rotating" &&
          status.kind !== "quiesced" &&
          status.kind !== "draining" &&
          status.kind !== "ownerRead" &&
          status.kind !== "workerOpening"
        )
          return [];
        await options.waitForChange();
      }
    }
  }
  return [];
}

export async function deleteInvalidatedDetails(
  ids: readonly string[],
  current: (id: string) => boolean,
  archive: { accountId: string; dispatchedAt: number } | undefined,
  options: {
    auth: { current(): string | null; epoch(): number };
    buffer: WriteBuffer;
    connection: WorkerConnection;
    journal: JournalBridge;
    memory: MemoryCacheStorage;
    requests: ReturnType<typeof createEpochRequests>;
    closed(): boolean;
    inMemory(): boolean;
    purgeCount(): number;
    activeWrite(): Promise<void> | null;
    reserve(slot: Promise<void>): void;
    release(slot: Promise<void>): void;
    waitForChange(): Promise<void>;
    onFailure(epoch: CacheEpoch, owner: string, error: WorkerRpcError): void;
    onDeleted(id: string): void;
  },
) {
  const { auth, buffer, connection, journal, memory, requests } = options;
  if (options.closed() || !ids.length) return [];
  const owner = archive?.accountId ?? auth.current();
  if (!owner) return [];
  const generation = auth.epoch();
  const purgeCount = options.purgeCount();
  const stillCurrent = () =>
    !options.closed() &&
    auth.current() === owner &&
    auth.epoch() === generation &&
    options.purgeCount() === purgeCount;
  const restores = await findArchiveRestores(journal, archive);
  if (!stillCurrent()) return [];
  const candidates = ids.filter((id) => !restores.has(id) && current(id));
  if (!candidates.length) return [];
  const dropBuffered = (ids: string[]) => {
    const batch = buffer.current(owner);
    if (batch) dropBatchDocDetails(batch, ids);
  };
  dropBuffered(candidates);
  for (
    let pending = options.activeWrite();
    pending;
    pending = options.activeWrite()
  )
    await pending;
  if (!stillCurrent()) return [];
  if (options.inMemory())
    return memory.deleteInvalidatedDocDetails?.(candidates, current) ?? [];
  const epoch = await connection.ensureActiveEpoch();
  if (!epoch)
    return stillCurrent() && options.inMemory()
      ? (memory.deleteInvalidatedDocDetails?.(candidates, current) ?? [])
      : [];
  for (
    let pending = options.activeWrite();
    pending;
    pending = options.activeWrite()
  )
    await pending;
  const slot = Promise.withResolvers<void>();
  options.reserve(slot.promise);
  try {
    return await retryDetailDelete(epoch, {
      connection,
      stillCurrent,
      waitForChange: options.waitForChange,
      onFailure: (target, error) => options.onFailure(target, owner, error),
      async apply(target) {
        const remaining = candidates.filter(current);
        if (!remaining.length) return [];
        dropBuffered(remaining);
        if (options.inMemory())
          return memory.deleteInvalidatedDocDetails?.(remaining, current) ?? [];
        const deleted = await requests.send(target, owner, "deleteDocDetails", {
          ids: remaining,
        });
        for (const id of deleted) options.onDeleted(id);
        return deleted;
      },
    });
  } finally {
    options.release(slot.promise);
    slot.resolve();
  }
}
