import { configureStoreRuntime } from "@codecast/client-store/store-runtime";
import { tickCoarseClocks } from "@codecast/client-hooks";
import { installMobileStorePersistence } from "./store-persistence-mobile";

export function installMobileStoreRuntime(): void {
  configureStoreRuntime({ tickCoarseClocks });
  installMobileStorePersistence();
}
