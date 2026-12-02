import type {
  InboxStoreState,
  InboxSession,
  ForkChild,
  SessionSummary,
} from "../inboxStore";
import { action, sync } from "../mutativeMiddleware";
import { isSessionHidden } from "../inbox/utils/session-classify";
import {
  setDismissedView,
  commitCurrentSession,
  recordCurrentConversationPointer,
} from "./navigation-slice";
import { declareViewNav } from "../viewNav";
import { isConvexId } from "../../lib/entityLinks";
import { dropCachedMessages } from "../store-eviction";
import type { BucketAssignmentItem } from "./buckets-and-reads-slice";

export type SessionSeedDraft = Pick<
  InboxStoreState,
  | "_lastViewedAt"
  | "_seenMessageCount"
  | "_seenUpToAt"
  | "activeTabId"
  | "bucketAssignments"
  | "clientState"
  | "clientStateInitialized"
  | "collapsedSections"
  | "conversations"
  | "currentConversation"
  | "currentSessionId"
  | "drafts"
  | "inlineImageConversationIds"
  | "lastFocusedConversationId"
  | "messageCacheBytes"
  | "messageCacheBytesByConversation"
  | "messages"
  | "optimisticForkChildren"
  | "pagination"
  | "pending"
  | "pendingHighlightQuery"
  | "pendingMessages"
  | "pendingNavigateId"
  | "pendingScrollToMessageId"
  | "pendingScrollToMessageTimestamp"
  | "pendingSessionCreates"
  | "queuedMessages"
  | "recentVisits"
  | "sessions"
  | "showMySessions"
  | "sidePanelSessionId"
  | "tabs"
  | "userMessages"
  | "viewingDismissedId"
>;

export type SessionSeedSliceState = {
  optimisticForkChildren: ForkChild[];
};

export type SessionSeedSliceActions = {
  injectSession: (session: InboxSession) => void;
  seedSession: (session: InboxSession) => void;
  preloadForkSessions: (forks: ForkChild[], forkedFrom?: string) => void;
  addOptimisticFork: (fork: ForkChild) => void;
  pruneOptimisticForks: (serverIds: Set<string>) => void;
  resolveForkSessionId: (sessionId: string, convexId: string) => void;
  discardForkStub: (stubId: string, parentId?: string) => void;
};

export type SessionSeedSlice = SessionSeedSliceState & SessionSeedSliceActions;

function seedSessionRow(
  draft: SessionSeedDraft,
  session: InboxSession,
): InboxSession {
  const existing = draft.sessions[session._id];
  const merged: InboxSession = { ...session };
  if (existing) {
    for (const k of Object.keys(existing) as (keyof InboxSession)[]) {
      if (existing[k] !== undefined) (merged as any)[k] = existing[k];
    }
  }
  draft.sessions[session._id] = merged;
  return merged;
}

const SUMMARY_PASSTHROUGH_KEYS = [
  "short_id",
  "rewind_staged",
  "project_path",
  "git_root",
  "forked_from",
  "parent_message_uuid",
  "parent_conversation_id",
  "user_id",
  "author_name",
  "author_avatar",
  "is_anchor",
  "standing_role_id",
  "org_role_id",
] as const;

export const TRIAGE_STAMP_KEYS = [
  "inbox_dismissed_at",
  "inbox_stashed_at",
  "inbox_snoozed_until",
  "inbox_stash_hidden",
  "inbox_killed_at",
  "inbox_pinned_at",
  "inbox_adopted_at",
] as const;

export function sessionRowFromSummary(summary: SessionSummary): InboxSession {
  const row = {
    _id: summary._id,
    session_id: summary.session_id || summary._id,
    title: summary.title,
    updated_at: summary.updated_at ?? summary.started_at ?? Date.now(),
    started_at: summary.started_at,
    agent_type: summary.agent_type || "claude_code",
    message_count: summary.message_count ?? 0,
    is_idle: summary.is_idle ?? true,
    has_pending: false,
  } as InboxSession;
  for (const k of SUMMARY_PASSTHROUGH_KEYS) {
    if (summary[k] !== undefined) (row as any)[k] = summary[k];
  }
  for (const k of TRIAGE_STAMP_KEYS) {
    if (summary[k] !== undefined) (row as any)[k] = summary[k] ?? null;
  }
  if (summary.inbox_pinned_at !== undefined)
    row.is_pinned = !!summary.inbox_pinned_at;
  if (summary.is_anchor === undefined && summary.anchor_id !== undefined)
    row.is_anchor = !!summary.anchor_id;
  return row;
}

export function sessionRowFromConversation(
  id: string,
  data: any,
): InboxSession {
  return sessionRowFromSummary({
    ...data,
    _id: id,
    author_name: data.user?.name ?? null,
  });
}

export function createSessionSeedSlice(
  set: any,
  get: () => InboxStoreState,
): SessionSeedSlice {
  return {
    injectSession: action(function (
      this: SessionSeedDraft,
      session: InboxSession,
    ) {
      const merged = seedSessionRow(this, session);
      if (isSessionHidden(merged)) {
        setDismissedView(this, session._id);
      } else {
        declareViewNav("gesture");
        commitCurrentSession(this, session._id);
      }
    }),
    seedSession: sync(function (this: SessionSeedDraft, session: InboxSession) {
      if (this.pending[`sessions:${session._id}`]?.type === "exclude") return;
      seedSessionRow(this, session);
    }),
    preloadForkSessions: sync(function (
      this: SessionSeedDraft,
      forks: ForkChild[],
      forkedFrom?: string,
    ) {
      for (const f of forks) {
        const id = f?._id;
        if (!id || !isConvexId(id)) continue;
        if (this.pending[`sessions:${id}`]?.type === "exclude") continue;
        const existing = this.sessions[id];
        if (existing) {
          for (const k of TRIAGE_STAMP_KEYS) {
            if (f[k] !== undefined && (existing as any)[k] === undefined) {
              (existing as any)[k] = f[k] ?? null;
              if (k === "inbox_pinned_at" && existing.is_pinned === undefined) {
                existing.is_pinned = !!f[k];
              }
            }
          }
          continue;
        }
        if (!this.conversations[id])
          this.conversations[id] = { _id: id } as any;
        this.sessions[id] = sessionRowFromSummary({
          ...f,
          forked_from: f.forked_from ?? forkedFrom ?? null,
        });
      }
    }),
    optimisticForkChildren: [],
    addOptimisticFork: (fork: ForkChild) => {
      set((s: InboxStoreState) => ({
        optimisticForkChildren: [...s.optimisticForkChildren, fork],
      }));
    },
    pruneOptimisticForks: (serverIds: Set<string>) => {
      const current = get().optimisticForkChildren;
      const filtered = current.filter((f: ForkChild) => !serverIds.has(f._id));
      if (filtered.length === current.length) return;
      set({ optimisticForkChildren: filtered });
    },
    resolveForkSessionId: (sessionId: string, convexId: string) => {
      if (sessionId === convexId) return;
      get()._rekeySession(sessionId, convexId);
    },
    discardForkStub: sync(function (
      this: SessionSeedDraft,
      stubId: string,
      parentId?: string,
    ) {
      delete this.sessions[stubId];
      delete this.conversations[stubId];
      dropCachedMessages(this, stubId);
      delete this.pendingMessages[stubId];
      delete this.drafts[stubId];
      for (const [key, row] of Object.entries(this.bucketAssignments) as Array<
        [string, BucketAssignmentItem]
      >) {
        if (row.conversation_id === stubId) delete this.bucketAssignments[key];
      }
      this.optimisticForkChildren = this.optimisticForkChildren.filter(
        (f: ForkChild) => f._id !== stubId,
      );
      if (this.currentSessionId === stubId) {
        declareViewNav("rekey");
        this.currentSessionId = parentId ?? null;
        recordCurrentConversationPointer(this, parentId);
      }
    }),
  };
}
