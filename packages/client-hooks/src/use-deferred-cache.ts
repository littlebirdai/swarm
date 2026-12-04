import type { ClientSyncStoreKey } from "@codecast/client-store/client-sync-registry";
import { useClientRuntime } from "./runtime";

export function useDeferredCache(
  key: ClientSyncStoreKey,
  wanted = true,
): boolean {
  return useClientRuntime().useDeferredCache(key, wanted);
}
