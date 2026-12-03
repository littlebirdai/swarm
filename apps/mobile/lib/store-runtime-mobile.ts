import { configureStoreRuntime } from "@codecast/web/store/store-runtime";
import { tickCoarseClocks } from "@codecast/client-hooks";

export function installMobileStoreRuntime(): void {
  configureStoreRuntime({ tickCoarseClocks });
}
