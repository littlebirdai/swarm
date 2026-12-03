import { getStoreRuntime } from "../store-runtime";
import type { InboxStoreState, RecentVisit } from "../inbox-store";
import {
  toggleFilterTerm,
  type ProjectFilterTerm,
  type BucketFilterTerm,
} from "../inbox/utils/manual-ordering";
import { action, sync } from "../mutative-middleware";
import {
  chipProjectFilters,
  chipBucketFilters,
} from "../inbox/view/inbox-chips";
import { resolveInboxViewMode } from "./client-state-slice";
import type { InboxViewMode } from "../client-prefs-types";
import {
  sameInboxView,
  type InboxViewSnapshot,
} from "@codecast/inbox/inbox-view-snapshot";
import {
  recordVisitInDraft,
  commitCurrentSession,
  recordCurrentConversationPointer,
} from "./navigation-slice";
import {
  sessionFocusKind,
  type SessionFocusKind,
} from "@codecast/inbox/inbox-routing";
import { computeVisualOrder } from "../inbox/view/inbox-visual-order";
import { declareViewNav } from "../view-nav";
import { syncActiveInboxTabPath, type AppTab } from "./tabs-slice";
import type { DeviceNameSource } from "@codecast/machines/deviceName";
import { projectAxisLabel } from "../work-projects";

export type InboxViewFiltersDraft = Pick<
  InboxStoreState,
  | "_lastViewedAt"
  | "_seenMessageCount"
  | "_seenUpToAt"
  | "activeBucketFilter"
  | "activeProjectFilter"
  | "activeProjectPath"
  | "activeTabId"
  | "bucketAssignments"
  | "buckets"
  | "chipFilterExclude"
  | "clientState"
  | "clientStateInitialized"
  | "collapsedSections"
  | "conversations"
  | "currentConversation"
  | "currentSessionId"
  | "extraBucketFilters"
  | "extraProjectFilters"
  | "lastFocusedConversationId"
  | "machineRoster"
  | "pendingHighlightQuery"
  | "pendingMessages"
  | "pendingNavigateId"
  | "pendingScrollToMessageId"
  | "pendingScrollToMessageTimestamp"
  | "pendingSessionCreates"
  | "projects"
  | "recentVisits"
  | "sessions"
  | "sessionsWithQueuedMessages"
  | "showMySessions"
  | "sidePanelSessionId"
  | "tabs"
  | "viewingDismissedId"
>;

export type InboxViewFiltersSliceState = {
  activeProjectPath: string | null;
  activeProjectFilter: string | null;
  chipFilterExclude: boolean;
  extraProjectFilters: ProjectFilterTerm[];
  activeBucketFilter: string | null;
  extraBucketFilters: BucketFilterTerm[];
  recentVisits: RecentVisit[];
  showMySessions: boolean;
  showFavorites: boolean;
};

export type InboxViewFiltersSliceActions = {
  setActiveProjectFilter: (
    name: string | null,
    path?: string | null,
    exclude?: boolean,
    extras?: ProjectFilterTerm[],
  ) => void;
  toggleProjectFilterTerm: (
    name: string,
    path: string | null,
    exclude: boolean,
  ) => void;
  setActiveBucketFilter: (
    bucketId: string | null,
    exclude?: boolean,
    extras?: BucketFilterTerm[],
  ) => void;
  toggleBucketFilterTerm: (bucketId: string, exclude: boolean) => void;
  inboxViewMode: () => InboxViewMode;
  setInboxViewMode: (mode: InboxViewMode) => void;
  cycleInboxViewMode: () => void;
  setSessionManualOrders: (keys: Record<string, number>) => void;
  recordRecentVisit: (visit: Omit<RecentVisit, "ts">) => void;
  markSessionSeen: (id: string) => void;
  setShowMySessions: (show: boolean) => void;
  setShowFavorites: (show: boolean) => void;
  setShowOldSessions: (show: boolean) => void;
};

export type InboxViewFiltersSlice = InboxViewFiltersSliceState &
  InboxViewFiltersSliceActions;

export function snapshotInboxViewFromDraft(draft: any): InboxViewSnapshot {
  const ui = draft.clientState?.ui ?? {};
  const extras: BucketFilterTerm[] = (draft.extraBucketFilters ?? []).map(
    (t: BucketFilterTerm) => ({ id: t.id, exclude: !!t.exclude }),
  );
  const projectExtras: ProjectFilterTerm[] = (
    draft.extraProjectFilters ?? []
  ).map((t: ProjectFilterTerm) => ({
    id: t.id,
    path: t.path ?? null,
    exclude: !!t.exclude,
  }));
  return {
    bucket: draft.activeBucketFilter ?? null,
    project: draft.activeProjectFilter ?? null,
    projectPath: draft.activeProjectPath ?? null,
    exclude: !!draft.chipFilterExclude,
    ...(extras.length ? { extras } : {}),
    ...(projectExtras.length ? { projectExtras } : {}),
    mode: ui.inbox_view_mode ?? (ui.inbox_flat_view ? "time" : "grouped"),
  };
}

export function evictFocusOutsideOrderInDraft(
  draft: InboxViewFiltersDraft,
  focusKind: SessionFocusKind,
) {
  const usesPanel = focusKind === "panel";
  const focusedId = usesPanel
    ? draft.sidePanelSessionId
    : (draft.viewingDismissedId ?? draft.currentSessionId);
  if (!focusedId) return;
  const ordered = computeVisualOrder(draft);
  if (ordered.some((s) => s._id === focusedId)) return;
  const top = ordered[0]?._id ?? null;
  if (usesPanel) {
    draft.sidePanelSessionId = top;
    return;
  }
  declareViewNav("gesture");
  if (top) {
    commitCurrentSession(draft, top);
    return;
  }
  draft.currentSessionId = null;
  draft.viewingDismissedId = null;
  recordCurrentConversationPointer(draft, undefined);
  syncActiveInboxTabPath(draft, null);
}

export function mountedPathname(draft: {
  activeTabId: string | null;
  tabs: Pick<AppTab, "id" | "path">[];
}): string | undefined {
  const tab = draft.activeTabId
    ? draft.tabs.find((t) => t.id === draft.activeTabId)
    : undefined;
  if (tab) return tab.path.split("?")[0];
  return typeof window !== "undefined" ? window.location?.pathname : undefined;
}

function commitChipFilterChange(
  draft: InboxViewFiltersDraft,
  prev: InboxViewSnapshot,
) {
  const next = snapshotInboxViewFromDraft(draft);
  if (sameInboxView(prev, next)) return;
  getStoreRuntime().pushInboxViewHistory(prev, next);
  evictFocusOutsideOrderInDraft(
    draft,
    sessionFocusKind(mountedPathname(draft), draft.currentConversation?.source),
  );
}

function setBucketFilterHeadInDraft(
  draft: InboxViewFiltersDraft,
  bucketId: string | null,
  exclude?: boolean,
  extras?: BucketFilterTerm[],
) {
  const prev = snapshotInboxViewFromDraft(draft);
  draft.activeBucketFilter = bucketId;
  draft.extraBucketFilters = bucketId && extras ? extras : [];
  draft.chipFilterExclude = bucketId
    ? !!exclude
    : draft.activeProjectFilter
      ? draft.chipFilterExclude
      : false;
  if (bucketId) {
    draft.activeProjectFilter = null;
    draft.activeProjectPath = null;
    draft.extraProjectFilters = [];
    if (!exclude)
      recordVisitInDraft(draft, {
        kind: "view",
        key: `label:${bucketId}`,
        label: (draft.buckets as any)[bucketId]?.name,
      });
  }
  commitChipFilterChange(draft, prev);
}

function setProjectFilterHeadInDraft(
  draft: InboxViewFiltersDraft,
  name: string | null,
  path?: string | null,
  exclude?: boolean,
  extras?: ProjectFilterTerm[],
) {
  const prev = snapshotInboxViewFromDraft(draft);
  draft.activeProjectFilter = name;
  draft.activeProjectPath = path ?? null;
  draft.extraProjectFilters = name && extras ? extras : [];
  draft.chipFilterExclude = name
    ? !!exclude
    : draft.activeBucketFilter
      ? draft.chipFilterExclude
      : false;
  if (name) {
    draft.activeBucketFilter = null;
    draft.extraBucketFilters = [];
    if (!exclude) {
      const roster = draft.machineRoster as unknown as Array<
        DeviceNameSource & {
          device_id: string;
        }
      >;
      const label = projectAxisLabel(name, draft.projects, (id) =>
        roster.find((d) => d.device_id === id),
      );
      recordVisitInDraft(draft, {
        kind: "view",
        key: `project:${name}`,
        label,
        path: path ?? undefined,
      });
    }
  }
  commitChipFilterChange(draft, prev);
}

export function createInboxViewFiltersSlice(
  set: any,
  get: () => InboxStoreState,
): InboxViewFiltersSlice {
  return {
    activeProjectPath: null,
    activeProjectFilter: null,
    chipFilterExclude: false,
    extraProjectFilters: [],
    setActiveProjectFilter: action(function (
      this: InboxViewFiltersDraft,
      name: string | null,
      path?: string | null,
      exclude?: boolean,
      extras?: ProjectFilterTerm[],
    ) {
      setProjectFilterHeadInDraft(this, name, path, exclude, extras);
    }),
    toggleProjectFilterTerm: action(function (
      this: InboxViewFiltersDraft,
      name: string,
      path: string | null,
      exclude: boolean,
    ) {
      if (!this.activeProjectFilter) {
        setProjectFilterHeadInDraft(this, name, path, exclude);
        return;
      }
      const prev = snapshotInboxViewFromDraft(this);
      const [head] = chipProjectFilters(this);
      const next = toggleFilterTerm(head, this.extraProjectFilters ?? [], {
        id: name,
        path,
        exclude,
      });
      this.activeProjectFilter = next.head?.id ?? null;
      this.activeProjectPath = next.head?.path ?? null;
      this.chipFilterExclude = next.head ? next.head.exclude : false;
      this.extraProjectFilters = next.extras;
      commitChipFilterChange(this, prev);
    }),
    activeBucketFilter: null,
    extraBucketFilters: [],
    setActiveBucketFilter: action(function (
      this: InboxViewFiltersDraft,
      bucketId: string | null,
      exclude?: boolean,
      extras?: BucketFilterTerm[],
    ) {
      setBucketFilterHeadInDraft(this, bucketId, exclude, extras);
    }),
    toggleBucketFilterTerm: action(function (
      this: InboxViewFiltersDraft,
      bucketId: string,
      exclude: boolean,
    ) {
      if (!this.activeBucketFilter) {
        setBucketFilterHeadInDraft(this, bucketId, exclude);
        return;
      }
      const prev = snapshotInboxViewFromDraft(this);
      const [head] = chipBucketFilters(this);
      const next = toggleFilterTerm(head, this.extraBucketFilters ?? [], {
        id: bucketId,
        exclude,
      });
      this.activeBucketFilter = next.head?.id ?? null;
      this.chipFilterExclude = next.head ? next.head.exclude : false;
      this.extraBucketFilters = next.extras;
      commitChipFilterChange(this, prev);
    }),
    inboxViewMode: () => resolveInboxViewMode(get().clientState.ui),
    setInboxViewMode: (mode: InboxViewMode) => {
      const state = get();
      const prev = snapshotInboxViewFromDraft(state);
      state.updateClientUI({
        inbox_view_mode: mode,
        inbox_flat_view: mode === "time" || mode === "recent",
      });
      if (mode !== "recent") state.thawRecentOrder();
      getStoreRuntime().pushInboxViewHistory(
        prev,
        snapshotInboxViewFromDraft(get()),
      );
    },
    cycleInboxViewMode: () => {
      const state = get();
      const cycle = state.inboxViewModesShown;
      if (!cycle?.length) return;
      state.setInboxViewMode(
        cycle[(cycle.indexOf(state.inboxViewMode()) + 1) % cycle.length],
      );
    },
    setSessionManualOrders: (keys: Record<string, number>) => {
      const current = get().clientState.ui?.inbox_manual_order ?? {};
      get().updateClientUI({ inbox_manual_order: { ...current, ...keys } });
    },
    recentVisits: [],
    recordRecentVisit: sync(function (
      this: InboxViewFiltersDraft,
      visit: Omit<RecentVisit, "ts">,
    ) {
      recordVisitInDraft(this, visit);
    }),
    markSessionSeen: sync(function (this: InboxViewFiltersDraft, id: string) {
      if (!id) return;
      const count =
        this.conversations[id]?.message_count ??
        this.sessions[id]?.message_count;
      if (typeof count === "number") this._seenMessageCount[id] = count;
      this._seenUpToAt[id] = Date.now();
    }),
    showMySessions: false,
    setShowMySessions: (show: boolean) =>
      set({ showMySessions: show, ...(show ? { showFavorites: false } : {}) }),
    showFavorites: false,
    setShowFavorites: (show: boolean) =>
      set({ showFavorites: show, ...(show ? { showMySessions: false } : {}) }),
    setShowOldSessions: (show: boolean) =>
      get().updateClientUI({ inbox_show_old: show }),
  };
}
