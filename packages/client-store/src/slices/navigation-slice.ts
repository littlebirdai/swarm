import { getStoreRuntime } from "../store-runtime";
import type {
  InboxStoreState,
  InboxSession,
  TriggerStripRequest,
  RecentVisit,
} from "../inbox-store";
import { action } from "../mutative-middleware";
import {
  hasViewNavigated,
  recordNavEvent,
  declareViewNav,
  type ViewNavSource,
} from "../view-nav";
import {
  computeVisualOrder,
  type ScheduleNavSets,
} from "../inbox/view/inbox-visual-order";
import type { InboxViewMode } from "../client-prefs-types";
import { isSessionHidden } from "../inbox/utils/session-classify";
import { sortSessions } from "../inbox/utils/session-rank";
import type { InboxWalk } from "../inbox/view/inbox-chips";
import { syncActiveInboxTabPath } from "./tabs-slice";

export type NavigationDraft = Pick<
  InboxStoreState,
  | "_lastViewedAt"
  | "_seenMessageCount"
  | "_seenUpToAt"
  | "activeTabId"
  | "clientState"
  | "clientStateInitialized"
  | "collapsedSections"
  | "conversations"
  | "currentSessionId"
  | "lastFocusedConversationId"
  | "pendingHighlightQuery"
  | "pendingNavigateId"
  | "pendingScrollToMessageId"
  | "pendingScrollToMessageTimestamp"
  | "recentVisits"
  | "sessions"
  | "showMySessions"
  | "tabs"
  | "viewingDismissedId"
>;

export type NavigationSliceState = {};

export type NavigationSliceActions = {
  advanceToNext: () => void;
  navigateUp: () => void;
  navigateDown: () => void;
  setCurrentSession: (id: string, source?: ViewNavSource) => void;
  clearSelection: () => void;
  toggleCollapsedSection: (key: string) => void;
  setScheduleNavSets: (sets: ScheduleNavSets | null) => void;
  setInboxViewModesShown: (modes: readonly InboxViewMode[] | null) => void;
  setTriggerStripRequest: (req: TriggerStripRequest | null) => void;
  setComposerPrefill: (
    req: {
      convId: string;
      text: string;
    } | null,
  ) => void;
  setViewingDismissedId: (id: string | null) => void;
  getCurrentSession: () => InboxSession | null;
  navigateToSession: (id: string, source?: ViewNavSource) => void;
  requestNavigate: (
    id: string,
    opts?: {
      scrollToMessageId?: string | null;
      scrollToMessageTimestamp?: number | null;
      highlightQuery?: string | null;
      showMySessions?: boolean;
      source?: ViewNavSource;
    },
  ) => void;
  touchMru: (id: string) => void;
  sortedSessions: () => InboxSession[];
  visualOrder: () => InboxSession[];
  walkOrder: (walk: InboxWalk) => InboxSession[];
  getSession: (id: string) => InboxSession | undefined;
};

export type NavigationSlice = NavigationSliceState & NavigationSliceActions;

export function recordCurrentConversationPointer(
  draft: {
    clientState: {
      current_conversation_id?: string;
    };
    lastFocusedConversationId?: string | null;
  },
  id: string | undefined,
) {
  if (typeof document !== "undefined") {
    if (typeof document.hasFocus === "function" && !document.hasFocus()) return;
    if (
      typeof window !== "undefined" &&
      window.location?.pathname?.startsWith("/palette")
    )
      return;
  }
  draft.clientState.current_conversation_id = id;
  draft.lastFocusedConversationId = id ?? null;
}

export function commitCurrentSession(draft: NavigationDraft, id: string) {
  recordSessionView(draft, id, draft.currentSessionId);
  draft.currentSessionId = id;
  draft.viewingDismissedId = null;
  recordCurrentConversationPointer(draft, id);
  syncActiveInboxTabPath(draft, id);
}

export function setDismissedView(draft: NavigationDraft, id: string | null) {
  if (id && id !== draft.viewingDismissedId) {
    recordSessionView(
      draft,
      id,
      draft.viewingDismissedId ?? draft.currentSessionId,
    );
  }
  draft.viewingDismissedId = id;
  syncActiveInboxTabPath(draft, id ?? draft.currentSessionId);
}

export function recordSessionView(
  draft: any,
  id: string,
  prevId?: string | null,
) {
  if (!id) return;
  const now = Date.now();
  if (prevId && prevId !== id) {
    draft._seenUpToAt[prevId] = now;
    const seenCount =
      draft.conversations[prevId]?.message_count ??
      draft.sessions[prevId]?.message_count;
    if (typeof seenCount === "number")
      draft._seenMessageCount[prevId] = seenCount;
  }
  draft._lastViewedAt[id] = now;
  const title = draft.sessions[id]?.title ?? draft.conversations[id]?.title;
  recordVisitInDraft(draft, {
    kind: "session",
    key: id,
    label: title || undefined,
  });
}

export function recordVisitInDraft(draft: any, visit: Omit<RecentVisit, "ts">) {
  if (getStoreRuntime().isApplyingViewHistory()) return;
  const list: RecentVisit[] = draft.recentVisits ?? [];
  const pageOf = (v: Omit<RecentVisit, "ts">) =>
    v.kind === "page" ? (v.path ?? v.key.slice(5)).split(/[?#]/)[0] : null;
  const page = pageOf(visit);
  const next = list.filter(
    (v) => v.key !== visit.key && (page === null || pageOf(v) !== page),
  );
  next.unshift({ ...visit, ts: Date.now() });
  if (next.length > RECENT_VISITS_CAP) next.length = RECENT_VISITS_CAP;
  draft.recentVisits = next;
}

const RECENT_VISITS_CAP = 30;

export function createNavigationSlice(
  set: any,
  get: () => InboxStoreState,
): NavigationSlice {
  return {
    advanceToNext: () => {
      const currentId = get().currentSessionId;
      const idleSessions = get().walkOrder("yourMove");
      const currentIdleIdx = idleSessions.findIndex(
        (s: InboxSession) => s._id === currentId,
      );
      const nextIdle = idleSessions[currentIdleIdx + 1] || idleSessions[0];
      if (nextIdle && nextIdle._id !== currentId) {
        get().setCurrentSession(nextIdle._id);
      }
    },
    navigateUp: () => {
      get().freezeRecentForNav();
      const ordered = get().visualOrder();
      if (ordered.length === 0) return;
      const currentId = get().currentSessionId;
      const idx = ordered.findIndex((s: InboxSession) => s._id === currentId);
      const newIdx = Math.max(idx - 1, 0);
      if (newIdx === idx) return;
      get().navigateToSession(ordered[newIdx]._id);
    },
    navigateDown: () => {
      get().freezeRecentForNav();
      const ordered = get().visualOrder();
      if (ordered.length === 0) return;
      const currentId = get().currentSessionId;
      const idx = ordered.findIndex((s: InboxSession) => s._id === currentId);
      const newIdx = Math.min(idx + 1, ordered.length - 1);
      if (newIdx === idx) return;
      get().navigateToSession(ordered[newIdx]._id);
    },
    setCurrentSession: action(function (
      this: NavigationDraft,
      id: string,
      source: ViewNavSource = "gesture",
    ) {
      if (source === "gesture" && getStoreRuntime().divertSessionOpen(id))
        return;
      if (
        source === "adopt" &&
        (!this.clientStateInitialized || hasViewNavigated())
      ) {
        recordNavEvent({
          field: "currentSessionId",
          from: this.currentSessionId ?? null,
          to: id,
          source,
          blocked: this.clientStateInitialized
            ? "adopt after first view"
            : "adopt before hydration",
        });
        return;
      }
      declareViewNav(source);
      commitCurrentSession(this, id);
    }),
    clearSelection: action(function (this: NavigationDraft) {
      setDismissedView(this, null);
    }),
    toggleCollapsedSection: action(function (
      this: NavigationDraft,
      key: string,
    ) {
      this.collapsedSections = {
        ...this.collapsedSections,
        [key]: !this.collapsedSections[key],
      };
    }),
    setScheduleNavSets: (sets: ScheduleNavSets | null) =>
      set({ scheduleNavSets: sets }),
    setInboxViewModesShown: (modes: readonly InboxViewMode[] | null) =>
      set({ inboxViewModesShown: modes }),
    setTriggerStripRequest: (req: TriggerStripRequest | null) =>
      set({ triggerStripRequest: req }),
    setComposerPrefill: (
      req: {
        convId: string;
        text: string;
      } | null,
    ) => set({ composerPrefill: req }),
    setViewingDismissedId: action(function (
      this: NavigationDraft,
      id: string | null,
    ) {
      if (id && getStoreRuntime().divertSessionOpen(id)) return;
      setDismissedView(this, id);
    }),
    getCurrentSession: () => {
      const { sessions, currentSessionId } = get();
      if (!currentSessionId) return null;
      return sessions[currentSessionId] ?? null;
    },
    navigateToSession: action(function (
      this: NavigationDraft,
      id: string,
      source: ViewNavSource = "gesture",
    ) {
      if (source === "gesture" && getStoreRuntime().divertSessionOpen(id))
        return;
      declareViewNav(source);
      const session = this.sessions[id];
      if (session) {
        if (isSessionHidden(session)) {
          setDismissedView(this, id);
        } else {
          commitCurrentSession(this, id);
        }
      } else {
        this.pendingNavigateId = id;
        this.viewingDismissedId = null;
      }
    }),
    requestNavigate: action(function (
      this: NavigationDraft,
      id: string,
      opts?: {
        scrollToMessageId?: string | null;
        scrollToMessageTimestamp?: number | null;
        highlightQuery?: string | null;
        showMySessions?: boolean;
        source?: ViewNavSource;
      },
    ) {
      if (
        (opts?.source ?? "gesture") === "gesture" &&
        getStoreRuntime().divertSessionOpen(id, {
          messageId: opts?.scrollToMessageId,
        })
      )
        return;
      declareViewNav(opts?.source ?? "gesture");
      this.pendingNavigateId = id;
      if (opts && "scrollToMessageId" in opts)
        this.pendingScrollToMessageId = opts.scrollToMessageId ?? null;
      if (opts && "scrollToMessageTimestamp" in opts)
        this.pendingScrollToMessageTimestamp =
          opts.scrollToMessageTimestamp ?? null;
      if (opts && "highlightQuery" in opts)
        this.pendingHighlightQuery = opts.highlightQuery ?? null;
      if (opts?.showMySessions === false) this.showMySessions = false;
    }),
    touchMru: action(function (this: NavigationDraft, id: string) {
      recordSessionView(this, id, this.currentSessionId);
    }),
    sortedSessions: () => {
      return sortSessions(get().sessions).filter(
        (s: InboxSession) => !s.is_subagent && !s.parent_conversation_id,
      );
    },
    visualOrder: () => computeVisualOrder(get()),
    walkOrder: (walk: InboxWalk) => computeVisualOrder(get(), { walk }),
    getSession: (id: string) => {
      return get().sessions[id];
    },
  };
}
