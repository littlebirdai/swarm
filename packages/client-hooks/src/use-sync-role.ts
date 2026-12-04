import { useInboxStore } from "@codecast/client-store/inbox-store";
import { useClientRuntime } from "./runtime";

export function useIsSyncHost(): boolean {
  return useInboxStore((s) => s.syncRole !== "follower");
}

export function useSyncReplication(eligible: boolean): void {
  useClientRuntime().useSyncReplication(eligible);
}
