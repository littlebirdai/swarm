import { isDraft, original } from "mutative";
import {
  declareViewNav,
  freshHomeLaunchPending,
  hasViewNavigated,
} from "../view-nav";
import { bootLinkTarget } from "./tabs-slice";
import { resolveInboxHome } from "./client-state-slice";
import {
  SESSIONS_PRESERVE_FIELDS,
  SESSIONS_STRIP_FIELDS,
} from "../inbox/state/held-overlay-facts";
import { sortSessions } from "../inbox/utils/session-rank";
import type { InboxSession, InboxStoreState, SyncOpts } from "../inbox-store";
import type { createApplyIncomingSyncRows } from "../sync-row-apply";
import { syncTransaction } from "../sync-transaction";
import { getStoreRuntime } from "../store-runtime";
import { getStorePersistence } from "../store-persistence";
import {
  isDetailKey,
  thinTaskRow,
  taskCommentsRow,
  thinPullRequestRow,
  pullRequestDetailRow,
} from "@codecast/inbox/detail-rows";
import { evictDetailRows } from "../store-eviction";
import { sync } from "../mutative-middleware";
import { applySyncRecord, applySyncPatch } from "../sync-protocol";
import { pendingRowsUnsettled } from "../inbox-overlays";
import { reconcilePendingSendForSession } from "../inbox/state/pending-send";

export type SyncIntakeDraft = Pick<
  InboxStoreState,
  | "clientState"
  | "clientStateInitialized"
  | "conversations"
  | "currentSessionId"
  | "evictedCollections"
  | "feedConversations"
  | "feedCursors"
  | "feedHasMore"
  | "lastFocusedConversationId"
  | "mentionIndex"
  | "messages"
  | "pending"
  | "pendingMessages"
  | "sessionDecisions"
  | "sessions"
  | "showMySessions"
  | "syncMeta"
>;

export type SyncIntakeSliceDeps = {
  SYNC_REGISTRY: Record<string, SyncOpts>;
  applyIncomingSyncRows: ReturnType<typeof createApplyIncomingSyncRows>;
};

export type SyncIntakeSliceState = {};

export type SyncIntakeSliceActions = {
  syncTable: (field: string, incoming: any, opts?: SyncOpts) => void;
  applySyncTableRows: (field: string, incoming: any, opts?: SyncOpts) => void;
  syncRecord: (field: string, id: string, record: any) => void;
  applySyncRecordRow: (field: string, id: string, record: any) => void;
  syncOverlay: (
    field: string,
    overlayById: Record<string, Record<string, any>>,
  ) => void;
  clearAssignedPing: (conversationId: string) => void;
  recordSyncMeta: (
    key: string,
    patch: {
      cursor?: number;
      backfilledAt?: number;
      resumeCursor?: string | null;
      resumeAt?: number;
      resumeSince?: number;
    },
  ) => void;
  setEvictedCollections(keys: string[]): void;
  syncMentionIndex: (kind: "tasks" | "docs" | "plans", items: any[]) => void;
  mergeFeedConversations: (key: string, convs: any[]) => void;
  setFeedHasMore: (key: string, hasMore: boolean) => void;
  setFeedCursor: (key: string, cursor: string | null) => void;
};

export const SYNC_INTAKE_SYNC_OPTS: Record<string, SyncOpts> = {
  sessions: {
    altKey: "session_id",
    keepSelected: "currentSessionId",
    isDelta: true,
    preserveFields: SESSIONS_PRESERVE_FIELDS,
    stripFields: SESSIONS_STRIP_FIELDS,
    transform(draft, table, incoming) {
      const base = (isDraft(draft) ? original(draft) : draft) as typeof draft;
      for (const s of incoming as any[]) {
        if (!base.conversations[s._id] && !draft.conversations[s._id])
          draft.conversations[s._id] = { _id: s._id };
        if (!base.pendingMessages[s._id]?.length) continue;
        reconcilePendingSendForSession(
          draft.pendingMessages,
          s._id,
          (table[s._id] as InboxSession | undefined) ?? s,
          draft.currentSessionId,
          base.messages[s._id],
          draft,
        );
      }
      if (
        !draft.currentSessionId &&
        !draft.showMySessions &&
        Object.keys(table).length > 0 &&
        draft.clientStateInitialized &&
        !hasViewNavigated() &&
        !freshHomeLaunchPending()
      ) {
        const linked = bootLinkTarget(table);
        if (linked !== undefined) {
          if (linked) {
            declareViewNav("adopt");
            draft.currentSessionId = linked;
          }
          return;
        }
        if (resolveInboxHome(draft.clientState.ui) === "board") {
          draft.showMySessions = true;
          return;
        }
        const persisted =
          draft.lastFocusedConversationId ??
          draft.clientState.current_conversation_id;
        const sorted = sortSessions(table as Record<string, InboxSession>);
        declareViewNav("adopt");
        draft.currentSessionId =
          persisted && table[persisted] ? persisted : (sorted[0]?._id ?? null);
      }
    },
  },
  sessionThreads: {
    kind: "singleton",
    normalize: (v: any) =>
      v && typeof v === "object"
        ? { links: v.links ?? [], nodes: v.nodes ?? [] }
        : v,
  },
};

export type SyncIntakeSlice = SyncIntakeSliceState & SyncIntakeSliceActions;

type DetailSplit = {
  key: "taskComments" | "pullRequestDetails";
  thin: (row: any) => any;
  detail: (row: any, prev: any, now: number) => { _id: string } | null;
};

const DETAIL_SPLITS: Record<string, DetailSplit> = {
  tasks: { key: "taskComments", thin: thinTaskRow, detail: taskCommentsRow },
  pullRequests: {
    key: "pullRequestDetails",
    thin: thinPullRequestRow,
    detail: pullRequestDetailRow,
  },
};

function splitDetailRows(
  split: DetailSplit,
  rows: any[],
  held: Record<string, any> | undefined,
): {
  rows: any[];
  details: any[];
} {
  let thin: any[] | null = null;
  const details: any[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const slim = split.thin(row);
    if (slim === row) continue;
    (thin ??= rows.slice())[i] = slim;
    const prev = held?.[String(row._id)];
    const detail = prev ? split.detail(row, prev, Date.now()) : null;
    if (detail) details.push(detail);
  }
  return { rows: thin ?? rows, details };
}

export function createSyncIntakeSlice(
  get: () => InboxStoreState,
  deps: SyncIntakeSliceDeps,
): SyncIntakeSlice {
  return {
    syncTable(field: string, incoming: any, opts?: SyncOpts) {
      syncTransaction(() => {
        const split = DETAIL_SPLITS[field];
        if (split && Array.isArray(incoming)) {
          const out = splitDetailRows(
            split,
            incoming,
            (get() as any)[split.key],
          );
          if (out.details.length)
            get().applySyncTableRows(split.key, out.details);
          incoming = out.rows;
        }
        get().applySyncTableRows(field, incoming, opts);
        const state = get();
        if (
          getStoreRuntime().desktopPanelKind() === undefined &&
          Array.isArray(incoming) &&
          (opts?.isDelta ?? deps.SYNC_REGISTRY[field]?.isDelta) !== true &&
          state.evictedCollections.includes(field)
        ) {
          state.setEvictedCollections(
            state.evictedCollections.filter((key: string) => key !== field),
          );
          getStorePersistence().sqliteBackCursor();
        }
        if (isDetailKey(field) && Array.isArray(incoming) && incoming.length)
          evictDetailRows(get, field, incoming);
      });
    },
    applySyncTableRows: sync(deps.applyIncomingSyncRows),
    syncRecord(field: string, id: string, record: any) {
      syncTransaction(() => {
        const split = DETAIL_SPLITS[field];
        if (split && record && typeof record === "object") {
          const out = splitDetailRows(
            split,
            [record],
            (get() as any)[split.key],
          );
          if (out.details.length)
            get().applySyncTableRows(split.key, out.details);
          record = out.rows[0];
        }
        get().applySyncRecordRow(field, id, record);
      });
    },
    applySyncRecordRow: sync(function (
      this: SyncIntakeDraft,
      field: string,
      id: string,
      record: any,
    ) {
      if (
        field === "conversations" &&
        record?._id === id &&
        this.pending[`conversations:${id}`]?.value === "access-denied"
      ) {
        delete this.pending[`conversations:${id}`];
        delete this.pending[`sessions:${id}`];
      }
      const { record: protectedRecord, pending: newPending } = applySyncRecord(
        field,
        id,
        record,
        this.pending,
      );
      this.pending = newPending as any;
      const excludeKey = `${field}:${id}`;
      if (this.pending[excludeKey]?.type === "exclude") {
        const revived =
          field === "conversations" &&
          !!this.sessions[id] &&
          this.pending[`sessions:${id}`]?.type !== "exclude";
        if (!revived) return;
        delete this.pending[excludeKey];
      }
      const collection = (this as any)[field];
      if (
        field === "conversations" &&
        protectedRecord?.content_access === "summary"
      ) {
        collection[id] = protectedRecord;
        return;
      }
      const existing = collection?.[id];
      if (existing && protectedRecord) {
        const keys = Object.keys(protectedRecord);
        if (
          keys.length > 0 &&
          keys.every((k) => Object.is(existing[k], protectedRecord[k]))
        ) {
          return;
        }
      }
      if (!collection) {
        (this as any)[field] = { [id]: protectedRecord };
      } else if (!existing) {
        collection[id] = protectedRecord;
      } else {
        for (const key of Object.keys(protectedRecord)) {
          if (!Object.is(existing[key], protectedRecord[key])) {
            existing[key] = protectedRecord[key];
          }
        }
      }
    }),
    syncOverlay: sync(function (
      this: SyncIntakeDraft,
      field: string,
      overlayById: Record<string, Record<string, any>>,
    ) {
      const collection = (this as any)[field];
      if (!collection) return;
      const strip = deps.SYNC_REGISTRY[field]?.stripFields;
      const stripSet = strip?.length ? new Set(strip) : null;
      for (const id in overlayById) {
        const row = collection[id];
        if (!row) continue;
        const { fields, pending } = applySyncPatch(
          field,
          id,
          overlayById[id],
          [],
          this.pending,
        );
        if (pending !== this.pending) this.pending = pending;
        for (const key in fields) {
          if (stripSet?.has(key)) continue;
          if (!Object.is(row[key], fields[key])) row[key] = fields[key];
        }
        if (
          field === "sessions" &&
          pendingRowsUnsettled(this.pendingMessages[id])
        ) {
          reconcilePendingSendForSession(
            this.pendingMessages,
            id,
            row,
            this.currentSessionId,
            this.messages[id],
            this,
          );
        }
      }
    }),
    clearAssignedPing: sync(function (
      this: SyncIntakeDraft,
      conversationId: string,
    ) {
      const row = this.sessions[conversationId];
      if (row?.assigned_ping) row.assigned_ping = null;
    }),
    recordSyncMeta: sync(function (
      this: SyncIntakeDraft,
      key: string,
      patch: {
        cursor?: number;
        backfilledAt?: number;
        resumeCursor?: string | null;
        resumeAt?: number;
        resumeSince?: number;
      },
    ) {
      if (key.startsWith("synclog:"))
        throw new Error("Scope cursors use standalone records");
      const prev = this.syncMeta[key] ?? {};
      const next = { ...prev };
      if (
        typeof patch.cursor === "number" &&
        (prev.cursor === undefined
          ? patch.cursor >= 0
          : patch.cursor > prev.cursor)
      )
        next.cursor = patch.cursor;
      if (typeof patch.backfilledAt === "number")
        next.backfilledAt = patch.backfilledAt;
      if ("resumeCursor" in patch) {
        next.resumeCursor = patch.resumeCursor ?? undefined;
        next.resumeAt = patch.resumeCursor == null ? undefined : patch.resumeAt;
        next.resumeSince =
          patch.resumeCursor == null ? undefined : patch.resumeSince;
      }
      this.syncMeta[key] = next;
    }),
    setEvictedCollections: sync(function (
      this: SyncIntakeDraft,
      keys: string[],
    ) {
      this.evictedCollections = keys;
    }),
    syncMentionIndex: sync(function (
      this: SyncIntakeDraft,
      kind: "tasks" | "docs" | "plans",
      items: any[],
    ) {
      if (!items) return;
      const next: Record<string, any> = {};
      for (const it of items) {
        if (it && it._id) next[String(it._id)] = it;
      }
      if (!this.mentionIndex)
        this.mentionIndex = { tasks: {}, docs: {}, plans: {} } as any;
      (this.mentionIndex as any)[kind] = next;
    }),
    mergeFeedConversations: sync(function (
      this: SyncIntakeDraft,
      key: string,
      convs: any[],
    ) {
      const byId = new Map(
        (this.feedConversations[key] ?? []).map((c: any) => [c._id, c]),
      );
      for (const c of convs ?? []) byId.set(c._id, c);
      this.feedConversations[key] = [...byId.values()].sort(
        (a: any, b: any) => (b.updated_at ?? 0) - (a.updated_at ?? 0),
      );
    }),
    setFeedHasMore: sync(function (
      this: SyncIntakeDraft,
      key: string,
      hasMore: boolean,
    ) {
      this.feedHasMore[key] = hasMore;
    }),
    setFeedCursor: sync(function (
      this: SyncIntakeDraft,
      key: string,
      cursor: string | null,
    ) {
      this.feedCursors[key] = cursor;
    }),
  };
}
