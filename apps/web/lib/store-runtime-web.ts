import { configureStoreRuntime } from "../store/store-runtime";
import {
  desktopPanelKind,
  isWindowStoreActive,
  subscribeWindowStoreStart,
} from "./windowRole";
import {
  healTabPaths,
  isNonTabRoute,
  routerNavigate,
  shellTabPath,
} from "./tabRoutes";
import { tabSafePath, tabSafeTitle } from "./tab-safe-path";
import { directConversationId, isAgentDrivenTab } from "./desktopHandoff";
import { conversationRefInPath, conversationTabPath } from "./pathLabel";
import {
  isApplyingViewHistory,
  pushInboxViewHistory,
} from "./inboxViewHistory";
import { showsModern } from "./modernStyle";
import { msUntilInputQuiet, TYPING_QUIET_MS } from "./inputQuiet";
import { whileWindowVisible } from "./windowVisibleWork";
import { tickCoarseClocks } from "../hooks/useCoarseNow";
import { cancelDraftWrite, flushDraftWrite } from "./pendingDraftWrites";
import { noteFreshDoc } from "./docSyncCache";

function desktopShell() {
  return typeof window === "undefined"
    ? undefined
    : window.__CODECAST_ELECTRON__;
}

export function configureWebStoreRuntime(): void {
  configureStoreRuntime({
    isDesktopShell: () => !!desktopShell(),
    isDesktopTabWindow: () => desktopShell()?.isTabWindow === true,
    desktopPanelKind,
    isWindowStoreActive,
    subscribeWindowStoreStart,
    routerNavigate,
    healTabPaths,
    flushDraftWrite,
    cancelDraftWrite,
    noteFreshDoc,
    isApplyingViewHistory,
    pushInboxViewHistory,
    showsModern,
    isAgentDrivenTab,
    directConversationId,
    conversationRefInPath,
    conversationTabPath,
    tabSafePath,
    tabSafeTitle,
    isNonTabRoute,
    shellTabPath,
    tickCoarseClocks,
    msUntilInputQuiet: () => msUntilInputQuiet(TYPING_QUIET_MS),
    whileWindowVisible,
    toastError: (message) => {
      void import("sonner")
        .then(({ toast }) => toast.error(message))
        .catch(() => {});
    },
    toastSuccess: (message, description) => {
      void import("sonner")
        .then(({ toast }) =>
          toast.success(
            message,
            description !== undefined ? { description } : undefined,
          ),
        )
        .catch(() => {});
    },
  });
}

configureWebStoreRuntime();
