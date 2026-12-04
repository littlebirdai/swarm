import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { ClientSyncStoreKey } from "@codecast/client-store/client-sync-registry";
import type { detailReadPosition } from "@codecast/client-store/doc-detail-cache";
import type { ConvexReactClient } from "convex/react";
import type { PresenceAction, PresenceGrant } from "@codecast/secrets/secrets";

export type Reachability = {
  isOnline(): boolean;
  subscribe(onChange: () => void): () => void;
};

export type Lifecycle = {
  isVisible(): boolean;
  subscribe(onChange: () => void): () => void;
};

export type WhenInputQuiet = (
  run: () => void,
  maxDeferMs: number,
) => () => void;

export type Toast = {
  error(message: string): void;
  info?(message: string): void;
};

export type Clipboard = {
  writeText(text: string): Promise<void>;
};

export type Share = {
  share(content: {
    title?: string;
    text?: string;
    url?: string;
  }): Promise<void>;
};

export type AnalyticsPlatform = "desktop" | "web" | "mobile";

export type RemoveVerifiedArchivedBody = (
  id: string,
  accountId: string,
  dispatchedAt: number,
  position: ReturnType<typeof detailReadPosition>,
) => Promise<void>;

export type ConfirmPresence = (
  client: Pick<ConvexReactClient, "action" | "watchQuery">,
  action: PresenceAction,
  target: string,
) => Promise<PresenceGrant | null>;

export type OpenConnectUrl = (url: string, sameTab: boolean) => void;

export type ClientRuntime = {
  reachability: Reachability;
  lifecycle: Lifecycle;
  whenInputQuiet: WhenInputQuiet;
  analyticsPlatform(): AnalyticsPlatform;
  windowDrawsTranscripts(): boolean;
  useSyncReplication(eligible: boolean): void;
  useDeferredCache(key: ClientSyncStoreKey, wanted: boolean): boolean;
  removeVerifiedArchivedBody: RemoveVerifiedArchivedBody;
  confirmPresence: ConfirmPresence;
  openConnectUrl: OpenConnectUrl;
  toast?: Toast;
  clipboard?: Clipboard;
  share?: Share;
};

function browserWindow(): Window | undefined {
  return typeof window !== "undefined" &&
    typeof window.addEventListener === "function"
    ? window
    : undefined;
}

const defaultReachability: Reachability = {
  isOnline: () =>
    typeof navigator !== "undefined" && typeof navigator.onLine === "boolean"
      ? navigator.onLine
      : true,
  subscribe: (onChange) => {
    const win = browserWindow();
    if (!win) return () => {};
    win.addEventListener("online", onChange);
    win.addEventListener("offline", onChange);
    return () => {
      win.removeEventListener("online", onChange);
      win.removeEventListener("offline", onChange);
    };
  },
};

const defaultLifecycle: Lifecycle = {
  isVisible: () =>
    typeof document !== "undefined" &&
    typeof document.visibilityState === "string"
      ? document.visibilityState === "visible"
      : true,
  subscribe: (onChange) => {
    if (
      typeof document === "undefined" ||
      typeof document.addEventListener !== "function"
    )
      return () => {};
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  },
};

const runAtOnce: WhenInputQuiet = (run) => {
  run();
  return () => {};
};

export const DEFAULT_CLIENT_RUNTIME: ClientRuntime = {
  reachability: defaultReachability,
  lifecycle: defaultLifecycle,
  whenInputQuiet: runAtOnce,
  analyticsPlatform: () => "web",
  windowDrawsTranscripts: () => true,
  useSyncReplication: () => {},
  useDeferredCache: () => true,
  removeVerifiedArchivedBody: async () => {},
  confirmPresence: async () => null,
  openConnectUrl: (url) => {
    browserWindow()?.open(url, "_blank", "noopener");
  },
};

let configuredRuntime: ClientRuntime = DEFAULT_CLIENT_RUNTIME;

export function configureClientHooksRuntime(
  overrides: Partial<ClientRuntime>,
): void {
  configuredRuntime = { ...configuredRuntime, ...overrides };
}

export function resetClientHooksRuntime(): void {
  configuredRuntime = DEFAULT_CLIENT_RUNTIME;
}

export function getClientHooksRuntime(): ClientRuntime {
  return configuredRuntime;
}

const ClientRuntimeContext = createContext<ClientRuntime | null>(null);

export function ClientRuntimeProvider({
  runtime,
  children,
}: {
  runtime: Partial<ClientRuntime>;
  children: ReactNode;
}) {
  const parent = useContext(ClientRuntimeContext);
  const value = useMemo(
    () => ({ ...(parent ?? configuredRuntime), ...runtime }),
    [parent, runtime],
  );
  return (
    <ClientRuntimeContext.Provider value={value}>
      {children}
    </ClientRuntimeContext.Provider>
  );
}

export function useClientRuntime(): ClientRuntime {
  return useContext(ClientRuntimeContext) ?? configuredRuntime;
}
