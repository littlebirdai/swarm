import { useSyncTasksWithArgs } from "@codecast/client-hooks/use-sync-tasks";
import { useWorkspaceArgs } from "./useWorkspaceArgs";

export function useSyncTasks() {
  return useSyncTasksWithArgs(useWorkspaceArgs());
}
