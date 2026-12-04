import { useSyncPlansWithArgs } from "@codecast/client-hooks/use-sync-plans";
import { useWorkspaceArgs } from "./useWorkspaceArgs";

export function useSyncPlans(statusFilter?: string) {
  return useSyncPlansWithArgs(useWorkspaceArgs(), statusFilter);
}
