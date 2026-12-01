import type { Patch } from "mutative";
import { WEB_COLLECTION_INDEXES } from "../../clientSyncRegistry";
import { patchedIds } from "../../idb-collection-diff";
import { accountKeyOf } from "./cursor-backing";
import type { PendingWriteBatch } from "./patch-payload";
import type { CacheEpoch } from "./protocol";

export type WriteBuffer = {
  current(principal: string): PendingWriteBatch | null;
  ensure(principal: string): PendingWriteBatch;
  deleteConversationMessages(
    principal: string,
    ids: readonly string[],
    authEpoch: number,
  ): void;
  take(): PendingWriteBatch | null;
  requeue(failed: PendingWriteBatch): void;
  clear(): void;
  followEpoch(epoch: CacheEpoch | null): void;
  purge(): void;
  scope(): number;
  holds(batch: PendingWriteBatch): boolean;
  replay(
    batch: PendingWriteBatch,
    principal: string | null,
    apply: (batch: PendingWriteBatch) => void,
  ): void;
};

function mergePatchedState(
  previous: PendingWriteBatch["state"],
  next: PendingWriteBatch["state"],
  patches: readonly Patch[],
) {
  const state = { ...previous, ...next };
  for (const key of Object.keys(next)) {
    if (
      !Object.hasOwn(WEB_COLLECTION_INDEXES, key) ||
      !previous[key] ||
      !next[key]
    )
      continue;
    const changed = patchedIds(patches, key);
    if (!changed) continue;
    const merged = { ...previous[key], ...next[key] };
    for (const id of changed)
      if (!Object.hasOwn(next[key], id)) delete merged[id];
    state[key] = merged;
  }
  return state;
}

export function stagePatches(
  batch: PendingWriteBatch,
  patches: Patch[],
  state: PendingWriteBatch["state"],
  evictions: readonly { key: string; id: string }[],
) {
  const next: PendingWriteBatch["state"] = {};
  for (const { path } of patches) {
    const key = path[0];
    if (typeof key === "string" && Object.hasOwn(state, key))
      next[key] = state[key];
  }
  if (state.currentUser?._id) next.currentUser = state.currentUser;
  for (const key of [
    "pending",
    "liveInboxIdList",
    "lastFocusedConversationId",
  ]) {
    if (state[key] !== undefined) next[key] = state[key];
  }
  batch.state = mergePatchedState(batch.state, next, patches);
  batch.patches.push(...patches);
  for (const { key, id } of evictions) {
    let set = batch.evictions.get(key);
    if (!set) batch.evictions.set(key, (set = new Set()));
    set.add(id);
  }
}

export function createWriteBuffer(): WriteBuffer {
  let batch: PendingWriteBatch | null = null;
  let seenKey: string | null = null;
  let scope = 0;

  const matches = (candidate: PendingWriteBatch, principal: string) =>
    candidate.principal === principal && candidate.accountKey === seenKey;

  return {
    current(principal) {
      return batch && matches(batch, principal) ? batch : null;
    },
    ensure(principal) {
      if (batch && !matches(batch, principal)) batch = null;
      batch ??= {
        principal,
        accountKey: seenKey,
        scope,
        patches: [],
        state: {},
        evictions: new Map(),
        conversations: new Map(),
      };
      return batch;
    },
    deleteConversationMessages(principal, ids, authEpoch) {
      const { conversations } = this.ensure(principal);
      for (const id of ids)
        conversations.set(id, { deleteAtAuthEpoch: authEpoch });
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
      batch.state = mergePatchedState(failed.state, batch.state, batch.patches);
      batch.patches = [...failed.patches, ...batch.patches];
      for (const [key, ids] of failed.evictions)
        batch.evictions.set(
          key,
          new Set([...ids, ...(batch.evictions.get(key) ?? [])]),
        );
      for (const [id, value] of failed.conversations) {
        const newer = batch.conversations.get(id);
        if (newer?.deleteAtAuthEpoch !== undefined) continue;
        batch.conversations.set(id, {
          deleteAtAuthEpoch: value.deleteAtAuthEpoch,
          messages: newer?.messages ?? value.messages,
          userMessages: newer?.userMessages ?? value.userMessages,
        });
      }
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
    replay(
      candidate,
      principal: string | null,
      apply: (batch: PendingWriteBatch) => void,
    ) {
      if (candidate.scope === scope && candidate.principal === principal)
        apply(candidate);
    },
  };
}
