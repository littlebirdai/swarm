import { getStoreRuntime } from "../store-runtime";
import { action } from "../mutative-middleware";
import {
  countLeaves,
  findLeaf as findStageLeaf,
  insertLeaf as insertStageLeaf,
  leavesOf as stageLeavesOf,
  MAX_STAGE_LEAVES,
  moveLeaf as moveStageLeaf,
  removeLeaf as removeStageLeaf,
  seedLeafId as stageSeedLeafId,
  setBranchSizes as setStageBranchSizes,
  setLeafPath as setStageLeafPath,
  type SplitEdge,
  type SplitTarget,
  type StageNode,
} from "../stage-split";
import { adoptWorkspaceSnapshot, type WorkspaceState } from "../workspace";
import { persistWorkspace } from "./workspace-slice";

export type AppTab = {
  id: string;
  title: string;
  path: string;
  sessionId?: string;
  createdAt: number;
  workspace?: WorkspaceState;
  railSessionId?: string | null;
  layout?: StageNode;
  focusedLeafId?: string;
};

export type StageInsertOpts = { id?: string; focus?: boolean };

export type TabsSliceState = {
  tabs: AppTab[];
  activeTabId: string | null;
};

export type TabsSliceActions = {
  openTab: (opts: {
    path: string;
    title: string;
    sessionId?: string;
    makeActive?: boolean;
  }) => string;
  closeTab: (id: string) => void;
  switchTab: (id: string) => void;
  updateTab: (id: string, patch: Partial<AppTab>) => void;
  saveCurrentTabState: (patch?: Partial<AppTab>) => void;
  stageInsertLeaf: (
    target: SplitTarget,
    edge: SplitEdge,
    path: string,
    opts?: StageInsertOpts,
  ) => string | null;
  stageSetLeafPath: (leafId: string, path: string) => void;
  stageFocusLeaf: (leafId: string) => void;
  stageCloseLeaf: (leafId: string) => void;
  stageExpandLeaf: (leafId: string) => void;
  stageMoveLeaf: (leafId: string, target: SplitTarget, edge: SplitEdge) => void;
  stageSetSizes: (branchId: string, sizes: number[]) => void;
};

export type TabsSlice = TabsSliceState & TabsSliceActions;

type TabsDraft = {
  tabs: AppTab[];
  activeTabId: string | null;
  workspace: WorkspaceState;
  sidePanelSessionId: string | null;
};

function withTabPath(tab: AppTab, raw: string): AppTab {
  const path = getStoreRuntime().tabSafePath(raw);
  if (tab.layout && tab.focusedLeafId) {
    return {
      ...tab,
      path,
      layout: setStageLeafPath(tab.layout, tab.focusedLeafId, path),
    };
  }
  return { ...tab, path: getStoreRuntime().conversationTabPath(path) };
}

function patchedTab(t: AppTab, patch: Partial<AppTab>): AppTab {
  const { path, ...rest } = patch;
  if (rest.layout)
    rest.layout = stageLeavesOf(rest.layout).reduce(
      (root, l) => setStageLeafPath(root, l.id, l.path),
      rest.layout,
    );
  const base =
    path !== undefined && rest.layout === undefined ? withTabPath(t, path) : t;
  const next = {
    ...base,
    ...rest,
    ...(path !== undefined && rest.layout !== undefined
      ? { path: getStoreRuntime().tabSafePath(path) }
      : {}),
  };
  return {
    ...next,
    title: getStoreRuntime().tabSafeTitle(next.path, next.title),
  };
}

export function bootLinkTarget(
  sessions: Record<string, unknown>,
  path?: string,
): string | null | undefined {
  if (path === undefined) {
    if (typeof window === "undefined" || !window.location) return undefined;
    path = window.location.pathname + window.location.search;
  }
  const ref = getStoreRuntime().conversationRefInPath(path);
  if (ref) return sessions[ref] ? ref : null;
  const page = path.split("?")[0].split("#")[0].replace(/\/+$/, "") || "/";
  if (
    page === "/" ||
    page === "/inbox" ||
    getStoreRuntime().isNonTabRoute(page)
  )
    return undefined;
  return null;
}

export function stampedTabPath(tab: AppTab): string {
  if (typeof window === "undefined" || !window.location) return tab.path;
  const live = window.location.pathname + window.location.search;
  const conv = getStoreRuntime().directConversationId(window.location.pathname);
  if (conv && tab.path.split("?")[0] === "/inbox") return `/inbox?s=${conv}`;
  if (getStoreRuntime().isNonTabRoute(window.location.pathname))
    return tab.path;
  return live;
}

function stampActiveTab(
  draft: {
    activeTabId: string | null;
    tabs: AppTab[];
    workspace: WorkspaceState;
    sidePanelSessionId: string | null;
  },
  patch?: Partial<AppTab>,
): void {
  if (!draft.activeTabId) return;
  draft.tabs = draft.tabs.map((t: AppTab) =>
    t.id === draft.activeTabId
      ? patchedTab(
          {
            ...withTabPath(t, stampedTabPath(t)),
            workspace: draft.workspace,
            railSessionId: draft.sidePanelSessionId,
          },
          patch ?? {},
        )
      : t,
  );
}

function restoreTabWorkspace(
  draft: {
    workspace: WorkspaceState;
    sidePanelSessionId: string | null;
  },
  tab: AppTab | undefined,
): void {
  if (!tab) return;
  const next = adoptWorkspaceSnapshot(
    draft.workspace as WorkspaceState,
    tab.workspace,
  );
  if (next !== draft.workspace) {
    draft.workspace = next;
    persistWorkspace(draft);
  }
  if (
    tab.railSessionId !== undefined &&
    tab.railSessionId !== draft.sidePanelSessionId
  ) {
    draft.sidePanelSessionId = tab.railSessionId;
  }
}

export function syncActiveInboxTabPath(
  draft: {
    activeTabId: string | null;
    tabs: AppTab[];
  },
  id: string | null,
): void {
  const tabId = draft.activeTabId;
  if (!tabId) return;
  const tab = draft.tabs.find((t) => t.id === tabId);
  if (!tab || tab.path.split("?")[0] !== "/inbox") return;
  const next = id ? `/inbox?s=${id}` : "/inbox";
  if (tab.path === next) return;
  draft.tabs = draft.tabs.map((t) =>
    t.id === tabId ? withTabPath(t, next) : t,
  );
}

export function createTabsSlice(): TabsSlice {
  return {
    tabs: [],
    activeTabId: null,

    openTab: action(function (
      this: TabsDraft,
      opts: {
        title: string;
        path: string;
        sessionId?: string;
        makeActive?: boolean;
      },
    ) {
      if (getStoreRuntime().isDesktopTabWindow()) {
        window.location.assign(opts.path);
        return "";
      }
      if (!opts?.path || typeof opts.path !== "string") return "";
      const id = `tab_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const path = getStoreRuntime().conversationTabPath(
        getStoreRuntime().shellTabPath(opts.path),
      );
      const tab: AppTab = {
        id,
        title: getStoreRuntime().tabSafeTitle(path, opts.title),
        path,
        sessionId: opts.sessionId,
        createdAt: Date.now(),
      };
      this.tabs = [...this.tabs, tab];
      if (opts.makeActive !== false) {
        stampActiveTab(this);
        this.activeTabId = id;
      }
      return id;
    }) as TabsSliceActions["openTab"],

    closeTab: action(function (this: TabsDraft, id: string) {
      const idx = this.tabs.findIndex((t: AppTab) => t.id === id);
      if (idx === -1) return;
      let newTabs = this.tabs.filter((t: AppTab) => t.id !== id);
      if (this.activeTabId === id) {
        const nextTab = newTabs[Math.min(idx, newTabs.length - 1)];
        this.activeTabId = nextTab?.id ?? null;
        if (
          nextTab &&
          !nextTab.layout &&
          getStoreRuntime().conversationTabPath(nextTab.path) !== nextTab.path
        ) {
          newTabs = newTabs.map((t: AppTab) =>
            t.id === nextTab.id
              ? { ...t, path: getStoreRuntime().conversationTabPath(t.path) }
              : t,
          );
        }
        this.tabs = newTabs;
        restoreTabWorkspace(this, nextTab);
        return;
      }
      this.tabs = newTabs;
    }) as TabsSliceActions["closeTab"],

    switchTab: action(function (this: TabsDraft, id: string) {
      if (this.activeTabId === id) return;
      stampActiveTab(this);
      this.activeTabId = id;
      restoreTabWorkspace(
        this,
        this.tabs.find((t: AppTab) => t.id === id),
      );
    }) as TabsSliceActions["switchTab"],

    updateTab: action(function (
      this: TabsDraft,
      id: string,
      patch: Partial<AppTab>,
    ) {
      const current = this.tabs.find((t: AppTab) => t.id === id);
      if (!current) return;
      if (
        patch.path !== undefined &&
        getStoreRuntime().isNonTabRoute(patch.path)
      ) {
        const { path: _dropped, ...rest } = patch;
        patch = rest;
      }
      let changed = false;
      for (const k in patch) {
        if ((current as any)[k] !== (patch as any)[k]) {
          changed = true;
          break;
        }
      }
      if (!changed) return;
      this.tabs = this.tabs.map((t: AppTab) =>
        t.id === id ? patchedTab(t, patch) : t,
      );
    }) as TabsSliceActions["updateTab"],

    saveCurrentTabState: action(function (
      this: TabsDraft,
      patch?: Partial<AppTab>,
    ) {
      if (!this.activeTabId) return;
      stampActiveTab(this, patch);
    }) as TabsSliceActions["saveCurrentTabState"],

    stageInsertLeaf: action(function (
      this: TabsDraft,
      target: SplitTarget,
      edge: SplitEdge,
      path: string,
      opts?: StageInsertOpts,
    ): string | null {
      const tab = this.tabs.find((t: AppTab) => t.id === this.activeTabId);
      if (!tab || getStoreRuntime().isNonTabRoute(path)) return null;
      const firstLeafId = tab.layout ? null : stageSeedLeafId(tab.id);
      const root: StageNode = tab.layout ?? {
        type: "leaf",
        id: firstLeafId!,
        path: tab.path,
      };
      if (countLeaves(root) >= MAX_STAGE_LEAVES) return null;
      const resolvedTarget =
        target === "root"
          ? "root"
          : tab.layout
            ? target
            : { leafId: firstLeafId! };
      const res = insertStageLeaf(root, resolvedTarget, edge, path, opts?.id);
      if (!res) return null;
      const focus = opts?.focus !== false;
      const focusedLeafId = focus
        ? res.leafId
        : (tab.focusedLeafId ?? firstLeafId!);
      this.tabs = this.tabs.map((t: AppTab) =>
        t.id === tab.id
          ? focus
            ? withTabPath({ ...t, layout: res.root, focusedLeafId }, path)
            : { ...t, layout: res.root, focusedLeafId }
          : t,
      );
      return res.leafId;
    }) as TabsSliceActions["stageInsertLeaf"],

    stageSetLeafPath: action(function (
      this: TabsDraft,
      leafId: string,
      path: string,
    ) {
      const tab = this.tabs.find((t: AppTab) => t.id === this.activeTabId);
      if (
        !tab?.layout ||
        getStoreRuntime().isNonTabRoute(path) ||
        !findStageLeaf(tab.layout, leafId)
      )
        return;
      const layout = setStageLeafPath(tab.layout, leafId, path);
      this.tabs = this.tabs.map((t: AppTab) =>
        t.id === tab.id
          ? t.focusedLeafId === leafId
            ? withTabPath({ ...t, layout }, path)
            : { ...t, layout }
          : t,
      );
    }) as TabsSliceActions["stageSetLeafPath"],

    stageFocusLeaf: action(function (this: TabsDraft, leafId: string) {
      const tab = this.tabs.find((t: AppTab) => t.id === this.activeTabId);
      if (!tab?.layout || tab.focusedLeafId === leafId) return;
      const leaf = findStageLeaf(tab.layout, leafId);
      if (!leaf) return;
      this.tabs = this.tabs.map((t: AppTab) =>
        t.id === tab.id ? { ...t, focusedLeafId: leafId, path: leaf.path } : t,
      );
    }) as TabsSliceActions["stageFocusLeaf"],

    stageCloseLeaf: action(function (this: TabsDraft, leafId: string) {
      const tab = this.tabs.find((t: AppTab) => t.id === this.activeTabId);
      if (!tab?.layout) return;
      const next = removeStageLeaf(tab.layout, leafId);
      if (next === tab.layout) return;
      if (!next || countLeaves(next) <= 1) {
        const survivor = next ? stageLeavesOf(next)[0] : null;
        this.tabs = this.tabs.map((t: AppTab) =>
          t.id === tab.id
            ? {
                ...t,
                layout: undefined,
                focusedLeafId: undefined,
                ...(survivor
                  ? {
                      path: getStoreRuntime().conversationTabPath(
                        survivor.path,
                      ),
                    }
                  : {}),
              }
            : t,
        );
        return;
      }
      const focused =
        tab.focusedLeafId && findStageLeaf(next, tab.focusedLeafId)
          ? tab.focusedLeafId
          : stageLeavesOf(next)[0].id;
      const path = findStageLeaf(next, focused)!.path;
      this.tabs = this.tabs.map((t: AppTab) =>
        t.id === tab.id
          ? { ...t, layout: next, focusedLeafId: focused, path }
          : t,
      );
    }) as TabsSliceActions["stageCloseLeaf"],

    stageExpandLeaf: action(function (this: TabsDraft, leafId: string) {
      const tab = this.tabs.find((t: AppTab) => t.id === this.activeTabId);
      if (!tab?.layout) return;
      const leaf = findStageLeaf(tab.layout, leafId);
      if (!leaf) return;
      this.tabs = this.tabs.map((t: AppTab) =>
        t.id === tab.id
          ? {
              ...t,
              layout: undefined,
              focusedLeafId: undefined,
              path: getStoreRuntime().conversationTabPath(leaf.path),
            }
          : t,
      );
    }) as TabsSliceActions["stageExpandLeaf"],

    stageMoveLeaf: action(function (
      this: TabsDraft,
      leafId: string,
      target: SplitTarget,
      edge: SplitEdge,
    ) {
      const tab = this.tabs.find((t: AppTab) => t.id === this.activeTabId);
      if (!tab?.layout) return;
      const next = moveStageLeaf(tab.layout, leafId, target, edge);
      if (!next) return;
      const path = findStageLeaf(next, leafId)!.path;
      this.tabs = this.tabs.map((t: AppTab) =>
        t.id === tab.id
          ? { ...t, layout: next, focusedLeafId: leafId, path }
          : t,
      );
    }) as TabsSliceActions["stageMoveLeaf"],

    stageSetSizes: action(function (
      this: TabsDraft,
      branchId: string,
      sizes: number[],
    ) {
      const tab = this.tabs.find((t: AppTab) => t.id === this.activeTabId);
      if (!tab?.layout) return;
      const layout = setStageBranchSizes(tab.layout, branchId, sizes);
      if (layout === tab.layout) return;
      this.tabs = this.tabs.map((t: AppTab) =>
        t.id === tab.id ? { ...t, layout } : t,
      );
    }) as TabsSliceActions["stageSetSizes"],
  };
}
