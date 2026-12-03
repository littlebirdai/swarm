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
};

let runtime: StoreRuntime = HEADLESS_STORE_RUNTIME;

export function configureStoreRuntime(adapters: Partial<StoreRuntime>): void {
  runtime = { ...HEADLESS_STORE_RUNTIME, ...adapters };
}

export function getStoreRuntime(): StoreRuntime {
  return runtime;
}
