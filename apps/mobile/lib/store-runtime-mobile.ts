import { configureStoreRuntime } from "@codecast/web/store/store-runtime";
import { configureWebStorePersistence } from "@codecast/web/lib/store-persistence-web";
import { tickCoarseClocks } from "@codecast/client-hooks";

export function installMobileStoreRuntime(): void {
  configureStoreRuntime({ tickCoarseClocks });
  configureWebStorePersistence();
}
