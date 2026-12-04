import { configureStoreRuntime } from "@swarm/client-store/store-runtime";
import { tickCoarseClocks } from "@swarm/client-hooks";
import { installMobileStorePersistence } from "./store-persistence-mobile";

export function installMobileStoreRuntime(): void {
  configureStoreRuntime({ tickCoarseClocks });
  installMobileStorePersistence();
}
