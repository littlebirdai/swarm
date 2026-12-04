import { DISPATCH_TABLE_MAP } from "../client-sync-registry";
import type {
  InboxStoreState,
  FeedCollection,
  InboxSession,
} from "../inbox-store";
import { sync } from "../mutative-middleware";
import { broadcastGesture } from "../gesture-bridge";
import { bridgeUserId } from "../inbox/utils/viewer-id";
import { original } from "mutative";
import { HIDDEN_OVERRIDE_SETTLE_MS } from "../inbox-overlays";
import { noteAuthorizedDeletes } from "../persistence/collection-diff";
import { CONVERSATION_FIELD_TWINS } from "@codecast/sessions/conversationFields";

export type SyncAcksDraft = InboxStoreState;

export type SyncAcksSliceDeps = {
  retireAckedLockInDraft: (draft: any, key: string, restore?: boolean) => void;
  retireScopeAck: (
    draft: InboxStoreState,
    scopeKey: string,
    upTo: number,
    restore: boolean,
  ) => void;
};

export type RetireAckedLock = (draft: any, key: string) => void;

export type SyncAcksSliceState = {};

export type SyncAcksSliceActions = {
  stampSyncAck: (
    patches: any,
    ack: Array<{
      scope_key: string;
      position: number;
    }>,
    sentAt: number,
    opts?: {
      local?: boolean;
      lockIds?: ReadonlySet<string> | readonly string[];
    },
  ) => void;
  forgetLockSeen: (keys: string[], rowPrefixes?: string[]) => void;
  retireAckedPending: (
    scopeKey: string,
    upTo: number,
    opts?: {
      restore?: boolean;
    },
  ) => void;
  releaseSettledFieldLocks: (ids: string[]) => void;
  removeAuthorizedScopeRows: (
    collection: FeedCollection,
    ids: string[],
  ) => void;
  markServerDeleted: (convId: string) => void;
  clearFeedExcludes: (collection: FeedCollection, ids: string[]) => void;
  applyHealedSessions: (ids: string[], rows: InboxSession[]) => void;
};

export type SyncAcksSlice = SyncAcksSliceState & SyncAcksSliceActions;

export function stampSyncAckInDraft(
  draft: any,
  patches: any,
  ack: Array<{
    scope_key: string;
    position: number;
  }>,
  sentAt: number,
  lockIds: ReadonlySet<string> | readonly string[] | undefined,
  retireAckedLock: RetireAckedLock,
): boolean {
  const ids = lockIds ? new Set(lockIds) : undefined;
  if (
    !patches ||
    typeof patches !== "object" ||
    !Array.isArray(ack) ||
    ack.length === 0
  )
    return false;
  const compact = ack.map((a) => ({ s: a.scope_key, p: a.position }));
  const stamp = (key: string) => {
    const entry = draft.pending[key] as any;
    if (!entry) return;
    if (
      compact.some(
        (a) => (draft.scopeRecords.cursors[a.s]?.position ?? 0) >= a.p,
      )
    ) {
      retireAckedLock(draft, key);
    } else {
      entry.ack = compact;
    }
  };
  for (const [table, byId] of Object.entries(patches)) {
    const storeKeys = TABLE_TO_STORE_KEYS[table];
    if (!storeKeys || !byId || typeof byId !== "object") continue;
    for (const [docId, fields] of Object.entries(byId as Record<string, any>)) {
      if (docId === "_" || !fields || typeof fields !== "object") continue;
      for (const storeKey of storeKeys) {
        for (const [field, sentValue] of Object.entries(
          fields as Record<string, any>,
        )) {
          const key = `${storeKey}:${docId}:${field}`;
          const entry = draft.pending[key] as any;
          if (!entry) continue;
          if (ids && entry.lock !== undefined) {
            if (!ids.has(entry.lock)) continue;
          } else {
            const v = entry.value;
            const same =
              v === sentValue ||
              (v !== null &&
                sentValue !== null &&
                typeof v === "object" &&
                typeof sentValue === "object" &&
                JSON.stringify(v) === JSON.stringify(sentValue));
            if (!same || (entry.ts ?? 0) > sentAt) continue;
          }
          stamp(key);
          const twin =
            storeKey === "sessions" ? ACK_DERIVED_TWINS[field] : undefined;
          if (twin) stamp(`${storeKey}:${docId}:${twin}`);
        }
      }
    }
  }
  return true;
}

const ACK_DERIVED_TWINS: Record<string, string> = CONVERSATION_FIELD_TWINS;

function tableToStoreKeys(): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [storeKey, cfg] of Object.entries(DISPATCH_TABLE_MAP))
    (out[cfg.table] ??= []).push(storeKey);
  return out;
}

const TABLE_TO_STORE_KEYS = tableToStoreKeys();

export function createSyncAcksSlice(
  get: () => InboxStoreState,
  deps: SyncAcksSliceDeps,
): SyncAcksSlice {
  return {
    stampSyncAck: sync(function (
      this: SyncAcksDraft,
      patches: any,
      ack: Array<{
        scope_key: string;
        position: number;
      }>,
      sentAt: number,
      opts?: {
        local?: boolean;
        lockIds?: ReadonlySet<string> | readonly string[];
      },
    ) {
      if (
        !stampSyncAckInDraft(
          this,
          patches,
          ack,
          sentAt,
          opts?.lockIds,
          deps.retireAckedLockInDraft,
        )
      )
        return;
      if (!opts?.local) {
        const lockIds = opts?.lockIds ? [...opts.lockIds] : undefined;
        broadcastGesture(
          {
            kind: "ack",
            patches,
            ack,
            sentAt,
            ts: Date.now(),
            ...(lockIds ? { lockIds } : {}),
          },
          bridgeUserId(this),
        );
      }
    }),
    forgetLockSeen: sync(function (
      this: SyncAcksDraft,
      keys: string[],
      rowPrefixes: string[] = [],
    ) {
      const forget = (key: string) => {
        const entry = this.pending[key] as any;
        if (entry?.type === "field" && entry.seen) delete entry.seen;
      };
      for (const key of keys) forget(key);
      if (rowPrefixes.length > 0) {
        for (const key of Object.keys(this.pending))
          if (rowPrefixes.some((p) => key.startsWith(p))) forget(key);
      }
    }),
    retireAckedPending: sync(function (
      this: SyncAcksDraft,
      scopeKey: string,
      upTo: number,
      opts?: {
        restore?: boolean;
      },
    ) {
      deps.retireScopeAck(this, scopeKey, upTo, !!opts?.restore);
    }),
    releaseSettledFieldLocks: sync(function (
      this: SyncAcksDraft,
      ids: string[],
    ) {
      const now = Date.now();
      const wanted = new Set(ids);
      const pending = (original(this) as InboxStoreState).pending;
      for (const [key, entry] of Object.entries(pending)) {
        if ((entry as any)?.type !== "field") continue;
        const parts = key.split(":");
        if (parts.length < 3 || !wanted.has(parts[1])) continue;
        const ts = (entry as any).ts;
        if (ts == null || now - ts < HIDDEN_OVERRIDE_SETTLE_MS) continue;
        delete this.pending[key];
      }
    }),
    removeAuthorizedScopeRows: sync(function (
      this: SyncAcksDraft,
      collection: FeedCollection,
      ids: string[],
    ) {
      noteAuthorizedDeletes(collection, ids);
      const rows = (this as any)[collection];
      for (const id of ids) {
        if (rows) delete rows[id];
        if (collection === "sessions") {
          delete this.conversations[id];
          delete this.messages[id];
        }
      }
      if (collection === "sessions")
        noteAuthorizedDeletes("conversations", ids);
    }),
    markServerDeleted: sync(function (this: SyncAcksDraft, convId: string) {
      const sess = this.sessions[convId] as any;
      if (sess) sess.server_deleted = true;
      const conv = this.conversations[convId] as any;
      if (conv) conv.server_deleted = true;
    }),
    clearFeedExcludes: sync(function (
      this: SyncAcksDraft,
      collection: FeedCollection,
      ids: string[],
    ) {
      for (const id of ids) {
        if (this.pending[`${collection}:${id}`]?.type === "exclude")
          delete this.pending[`${collection}:${id}`];
        if (
          collection === "sessions" &&
          this.pending[`conversations:${id}`]?.type === "exclude"
        ) {
          delete this.pending[`conversations:${id}`];
        }
      }
    }),
    applyHealedSessions: (ids: string[], rows: InboxSession[]) => {
      const store = get();
      store.releaseSettledFieldLocks(ids);
      if (!rows.length) return;
      store.clearFeedExcludes(
        "sessions",
        rows.map((r) => String(r._id)),
      );
      store.syncTable("sessions", rows);
    },
  };
}
