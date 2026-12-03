import type {
  SyncOpts,
  InboxStoreState,
  CargoCollection,
  CargoItem,
} from "../inbox-store";
import { sync } from "../mutative-middleware";
import { revokeCachedAccess } from "../cache-access";
import { broadcastGesture } from "../gesture-bridge";
import { bridgeUserId } from "../inbox/utils/viewer-id";
import { resetScopeCrawl } from "../scope-replay-apply";
import { applySyncPatch } from "../sync-protocol";
import { SYNC_ACTIVITY_FIELDS } from "../inbox/state/held-overlay-facts";
import { noteSyncApply } from "../sync-activity";
import { feedCoverMetaKey } from "@codecast/inbox/feed-catchup";

export type SyncCleanupDraft = InboxStoreState;

export type SyncCleanupSliceDeps = {
  dropSessionInDraft: (
    draft: InboxStoreState,
    id: string,
    now: number,
    serverDeleted?: boolean,
  ) => boolean;
  SYNC_REGISTRY: Record<string, SyncOpts>;
};

export type SyncCleanupSliceState = {};

export type SyncCleanupSliceActions = {
  dropRevokedConversations: (ids: string[], descendantsOnly?: boolean) => void;
  dropCachedMessagesDurably: (id: string) => void;
  pruneGhostSessions: (
    ids: string[],
    opts?: {
      serverDeleted?: boolean;
    },
  ) => void;
  purgeMemberTeamRows: (teamId: string, userId: string) => void;
  dropTeamFeedCache: (teamId: string) => void;
  clearSyncMeta: (key: string) => void;
  applyCargoFields: (
    coll: CargoCollection,
    id: string,
    fields: Record<string, any>,
    unset: string[],
  ) => boolean;
  applyCargoBatch: (items: CargoItem[]) => boolean[];
  noteSyncLogApply: (direct: number, refetch: number) => void;
  clearCrawlMetaForScope: (scopeKey: string) => void;
  setSyncLogLag: (scope: string, lag: number) => void;
  setLiveLoading: (scope: string, loading: boolean) => void;
  clearTombstones: (
    table: "savedViews" | "signals" | "sessionDecisions",
  ) => void;
  dropRows: (key: string, ids: string[]) => void;
};

export type SyncCleanupSlice = SyncCleanupSliceState & SyncCleanupSliceActions;

function teamFeedKeys(
  draft: {
    feedConversations: Record<string, any[]>;
  },
  teamId: string,
): string[] {
  const prefix = `${teamId}|`;
  return Object.keys(draft.feedConversations ?? {}).filter((k) =>
    k.startsWith(prefix),
  );
}

function applyCargoIn(
  draft: SyncCleanupDraft,
  { coll, id, fields, unset }: CargoItem,
  registry: SyncCleanupSliceDeps["SYNC_REGISTRY"],
): boolean {
  const collection = (draft as any)[coll] as Record<string, any> | undefined;
  const existing = collection?.[id];
  if (!existing) return false;
  if (draft.pending[`${coll}:${id}`]?.type === "exclude") return true;
  const strip = registry[coll]?.stripFields;
  const stripSet = strip?.length ? new Set(strip) : null;
  const {
    fields: protectedFields,
    unset: keptUnset,
    pending,
  } = applySyncPatch(coll, id, fields, unset, draft.pending);
  draft.pending = pending as any;
  let changed = false;
  for (const [k, v] of Object.entries(protectedFields)) {
    if (stripSet?.has(k)) continue;
    if (!Object.is(existing[k], v)) {
      existing[k] = v;
      changed = true;
    }
  }
  for (const k of keptUnset) {
    if (stripSet?.has(k)) continue;
    if (coll === "sessions") {
      if (existing[k] !== null) {
        existing[k] = null;
        changed = true;
      }
    } else if (k in existing) {
      delete existing[k];
      changed = true;
    }
  }
  if (changed && SYNC_ACTIVITY_FIELDS.has(coll)) noteSyncApply();
  return true;
}

function clearSyncMetaInDraft(
  draft: {
    syncMeta: Record<string, any>;
  },
  key: string,
) {
  if (key.startsWith("synclog:"))
    throw new Error("Scope cursors use standalone records");
  delete draft.syncMeta[key];
}

function dropTeamFeedCacheIn(
  draft: {
    feedConversations: Record<string, any[]>;
    feedHasMore: Record<string, any>;
    feedCursors: Record<string, any>;
    syncMeta: Record<string, any>;
  },
  teamId: string,
): void {
  for (const key of teamFeedKeys(draft, teamId)) {
    delete draft.feedConversations[key];
    delete draft.feedHasMore[key];
    delete draft.feedCursors[key];
    clearSyncMetaInDraft(draft, feedCoverMetaKey(key));
  }
}

export function dropRowFieldLocks(
  draft: any,
  id: string,
  colls: readonly ("sessions" | "conversations")[] = [
    "sessions",
    "conversations",
  ],
): void {
  const prefixes = colls.map((c) => `${c}:${id}:`);
  for (const key of Object.keys(draft.pending)) {
    if (prefixes.some((p) => key.startsWith(p))) delete draft.pending[key];
  }
}

export function createSyncCleanupSlice(
  set: any,
  get: () => InboxStoreState,
  deps: SyncCleanupSliceDeps,
): SyncCleanupSlice {
  return {
    dropRevokedConversations: sync(function (
      this: SyncCleanupDraft,
      ids: string[],
      descendantsOnly = false,
    ) {
      const ts = Date.now();
      const scope = descendantsOnly ? "descendants" : undefined;
      revokeCachedAccess(this, dropRowFieldLocks, ids, ts, scope);
      broadcastGesture({ kind: "revoke", ids, ts, scope }, bridgeUserId(this));
    }),
    dropCachedMessagesDurably: sync(function (
      this: SyncCleanupDraft,
      id: string,
    ) {
      const ts = Date.now();
      revokeCachedAccess(this, dropRowFieldLocks, [id], ts, "messages");
      broadcastGesture(
        { kind: "revoke", ids: [id], scope: "messages", ts },
        bridgeUserId(this),
      );
    }),
    pruneGhostSessions: sync(function (
      this: SyncCleanupDraft,
      ids: string[],
      opts?: {
        serverDeleted?: boolean;
      },
    ) {
      const now = Date.now();
      const removed: string[] = [];
      for (const id of ids) {
        if (!(id in this.sessions) && !(id in this.conversations)) continue;
        if (deps.dropSessionInDraft(this, id, now, opts?.serverDeleted))
          removed.push(id);
      }
      if (removed.length)
        broadcastGesture(
          { kind: "forget", ids: removed, ts: now },
          bridgeUserId(this),
        );
    }),
    purgeMemberTeamRows: sync(function (
      this: SyncCleanupDraft,
      teamId: string,
      userId: string,
    ) {
      for (const key of teamFeedKeys(this, teamId)) {
        const rows = this.feedConversations[key] as any[];
        const kept = rows.filter((c) => String(c?.user_id) !== userId);
        if (kept.length !== rows.length) this.feedConversations[key] = kept;
      }
    }),
    dropTeamFeedCache: sync(function (this: SyncCleanupDraft, teamId: string) {
      dropTeamFeedCacheIn(this, teamId);
    }),
    clearSyncMeta: sync(function (this: SyncCleanupDraft, key: string) {
      clearSyncMetaInDraft(this, key);
    }),
    applyCargoFields: sync(function (
      this: SyncCleanupDraft,
      coll: CargoCollection,
      id: string,
      fields: Record<string, any>,
      unset: string[],
    ): boolean {
      return applyCargoIn(
        this,
        { coll, id, fields, unset },
        deps.SYNC_REGISTRY,
      );
    }),
    applyCargoBatch: sync(function (
      this: SyncCleanupDraft,
      items: CargoItem[],
    ): boolean[] {
      return items.map((item) => applyCargoIn(this, item, deps.SYNC_REGISTRY));
    }),
    noteSyncLogApply: (direct: number, refetch: number) => {
      if (!direct && !refetch) return;
      set((s: any) => ({
        syncLogApplyStats: {
          direct: s.syncLogApplyStats.direct + direct,
          refetch: s.syncLogApplyStats.refetch + refetch,
        },
      }));
    },
    clearCrawlMetaForScope: sync(function (
      this: SyncCleanupDraft,
      scopeKey: string,
    ) {
      resetScopeCrawl(this, scopeKey);
    }),
    setSyncLogLag: (scope: string, lag: number) => {
      const cur = get().syncLogLag;
      if (scope in cur && cur[scope] === lag) return;
      set((s: any) => ({ syncLogLag: { ...s.syncLogLag, [scope]: lag } }));
    },
    setLiveLoading: (scope: string, loading: boolean) => {
      const cur = get().liveLoading;
      if (scope in cur && cur[scope] === loading) return;
      set((s: any) => ({
        liveLoading: { ...s.liveLoading, [scope]: loading },
      }));
    },
    clearTombstones: sync(function (
      this: SyncCleanupDraft,
      table: "savedViews" | "signals" | "sessionDecisions",
    ) {
      for (const key of Object.keys(this.pending)) {
        if (key.startsWith(`${table}:`)) delete (this.pending as any)[key];
      }
    }),
    dropRows: sync(function (
      this: SyncCleanupDraft,
      key: string,
      ids: string[],
    ) {
      const coll = (this as any)[key];
      if (!coll) return;
      for (const id of ids) if (id in coll) delete coll[id];
    }),
  };
}
