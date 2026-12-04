import { useSyncDocsPaginated } from "@swarm/client-hooks/use-sync-docs";
import { useWorkspaceArgs } from "./useWorkspaceArgs";

export function useSyncDocs() {
  return useSyncDocsPaginated(useWorkspaceArgs());
}
