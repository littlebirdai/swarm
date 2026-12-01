import { accountKeyOf } from "./hydrated-epoch";
import type { PendingWriteBatch } from "./patch-payload";
import type { CacheEpoch } from "./protocol";

export type WriteBuffer = {
  current(principal: string): PendingWriteBatch | null;
  ensure(principal: string): PendingWriteBatch;
  take(): PendingWriteBatch | null;
  requeue(failed: PendingWriteBatch): void;
  clear(): void;
  followEpoch(epoch: CacheEpoch | null): void;
  purge(): void;
  scope(): number;
  holds(batch: PendingWriteBatch): boolean;
};

export function createWriteBuffer(activeKey: () => string | null): WriteBuffer {
  let batch: PendingWriteBatch | null = null;
  let seenKey: string | null = null;
  let scope = 0;

  const matches = (candidate: PendingWriteBatch, principal: string) =>
    candidate.principal === principal && candidate.accountKey === activeKey();

  return {
    current(principal) {
      return batch && matches(batch, principal) ? batch : null;
    },
    ensure(principal) {
      if (batch && !matches(batch, principal)) batch = null;
      batch ??= {
        principal,
        accountKey: activeKey(),
        scope,
        patches: [],
        state: {},
        evictions: new Map(),
        conversations: new Map(),
      };
      return batch;
    },
    take() {
      const taken = batch;
      batch = null;
      return taken;
    },
    requeue(failed) {
      if (
        failed.scope !== scope ||
        (batch && batch.accountKey !== failed.accountKey)
      )
        return;
      if (!batch) {
        batch = failed;
        return;
      }
      batch.patches = [...failed.patches, ...batch.patches];
      batch.state = { ...failed.state, ...batch.state };
      for (const [key, ids] of failed.evictions)
        batch.evictions.set(
          key,
          new Set([...ids, ...(batch.evictions.get(key) ?? [])]),
        );
      for (const [id, value] of failed.conversations)
        batch.conversations.set(id, {
          ...value,
          ...batch.conversations.get(id),
        });
    },
    clear() {
      batch = null;
    },
    followEpoch(epoch) {
      if (!epoch) {
        seenKey = null;
        scope++;
        batch = null;
        return;
      }
      const key = accountKeyOf(epoch);
      if (seenKey === null) {
        seenKey = key;
        if (
          batch &&
          batch.accountKey === null &&
          batch.principal === epoch.principal
        )
          batch.accountKey = key;
      } else if (seenKey !== key) {
        seenKey = key;
        scope++;
      }
      if (batch && batch.accountKey !== key) batch = null;
    },
    purge() {
      seenKey = null;
      scope++;
      batch = null;
    },
    scope: () => scope,
    holds(candidate) {
      return candidate.scope === scope;
    },
  };
}
