import { configureStoreRuntime } from "../store/store-runtime";
import {
  desktopPanelKind,
  isWindowStoreActive,
  subscribeWindowStoreStart,
} from "./windowRole";
import { healTabPaths, routerNavigate } from "./tabRoutes";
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
    toastError: (message) => {
      void import("sonner")
        .then(({ toast }) => toast.error(message))
        .catch(() => {});
    },
  });
}

configureWebStoreRuntime();
