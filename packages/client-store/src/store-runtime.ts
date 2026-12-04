import { prefersModern } from "@codecast/inbox/modern-style";
import type { InboxViewSnapshot } from "@codecast/inbox/inbox-view-snapshot";

export type DesktopPanelKind =
  | "palette"
  | "people"
  | "call-panel"
  | "agent-dock";

export type RouterNavigateMode = "push" | "replace";

export type HealableTab = {
  path: string;
  title?: string;
  layout?: unknown;
  focusedLeafId?: unknown;
};

export type StoreRuntime = {
  isDesktopShell(): boolean;
  isDesktopTabWindow(): boolean;
  desktopPanelKind(): DesktopPanelKind | undefined;
  isWindowStoreActive(): boolean;
  subscribeWindowStoreStart(start: () => void): () => void;
  routerNavigate(
    path: string,
    mode: RouterNavigateMode,
    state: unknown,
  ): boolean;
  healTabPaths<T extends HealableTab>(tabs: T[]): T[];
  flushDraftWrite(id: string | null | undefined): void;
  cancelDraftWrite(id: string): void;
  noteFreshDoc(docId: string, opts: { empty: boolean }): void;
  toastError(message: string): void;
  toastSuccess(message: string, description?: string): void;
  soundDismiss(): void;
  soundKill(): void;
  soundIdle(key?: string, due?: () => boolean): void;
  divertSessionOpen(
    sessionId: string,
    opts?: { messageId?: string | null },
  ): boolean;
  isApplyingViewHistory(): boolean;
  pushInboxViewHistory(prev: InboxViewSnapshot, next: InboxViewSnapshot): void;
  showsModern(
    ui: { modern_style?: unknown; visual_style?: unknown } | null | undefined,
  ): boolean;
  isAgentDrivenTab(): boolean;
  directConversationId(path: string): string | null;
  conversationRefInPath(path: string): string | null;
  conversationTabPath(path: string): string;
  tabSafePath(path: string): string;
  tabSafeTitle(path: string, title: string): string;
  isNonTabRoute(path: string): boolean;
  shellTabPath(path: string | null | undefined): string;
  tickCoarseClocks(): void;
  msUntilInputQuiet(): number;
  whileWindowVisible(
    start: (resumed: boolean) => () => void,
    onResume?: () => void,
  ): () => void;
};

export const HEADLESS_STORE_RUNTIME: StoreRuntime = {
  isDesktopShell: () => false,
  isDesktopTabWindow: () => false,
  desktopPanelKind: () => undefined,
  isWindowStoreActive: () => true,
  subscribeWindowStoreStart: () => () => {},
  routerNavigate: () => false,
  healTabPaths: (tabs) => tabs,
  flushDraftWrite: () => {},
  cancelDraftWrite: () => {},
  noteFreshDoc: () => {},
  toastError: () => {},
  toastSuccess: () => {},
  soundDismiss: () => {},
  soundKill: () => {},
  soundIdle: () => {},
  divertSessionOpen: () => false,
  isApplyingViewHistory: () => false,
  pushInboxViewHistory: () => {},
  showsModern: prefersModern,
  isAgentDrivenTab: () => false,
  directConversationId: () => null,
  conversationRefInPath: () => null,
  conversationTabPath: (path) => path,
  tabSafePath: (path) => path,
  tabSafeTitle: (_path, title) => title,
  isNonTabRoute: () => false,
  shellTabPath: (path) => path || "/inbox",
  tickCoarseClocks: () => {},
  msUntilInputQuiet: () => 0,
  whileWindowVisible: (start) => start(false),
};

let runtime: StoreRuntime = HEADLESS_STORE_RUNTIME;
let provided: Partial<StoreRuntime> = {};
let configured: Partial<StoreRuntime> = {};

export function configureStoreRuntime(adapters: Partial<StoreRuntime>): void {
  configured = { ...adapters };
  runtime = { ...HEADLESS_STORE_RUNTIME, ...provided, ...configured };
}

export function provideStoreRuntime(adapters: Partial<StoreRuntime>): void {
  provided = { ...provided, ...adapters };
  runtime = { ...HEADLESS_STORE_RUNTIME, ...provided, ...configured };
}

export function getStoreRuntime(): StoreRuntime {
  return runtime;
}
