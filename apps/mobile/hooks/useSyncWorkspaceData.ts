import { api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore } from "@codecast/client-store/inbox-store";
import { useSyncCollection } from "@codecast/client-hooks/use-sync-collection";
import { useBootstrapCollection } from "@codecast/client-hooks/use-bootstrap-collection";
import { useSyncOrgTreeFeeder } from "@codecast/client-hooks/use-sync-org-tree";
import { useSyncViewerRoles } from "@codecast/client-hooks/use-sync-viewer-roles";
import { workspaceStamp } from "@codecast/client-hooks/use-workspace-args";
import { useSyncTasks } from "./useSyncTasks";
import { useSyncPlans } from "./useSyncPlans";
import { useSyncDocs } from "./useSyncDocs";
import { useWorkspaceArgs } from "./useWorkspaceArgs";

// The workspace's work data, fed ahead of any screen: notifications, tasks,
// plans, docs, projects and the org's roles. Teams and the roster are fed by
// StoreSyncBridge itself, beside the chat feeders that also need them.
// Mounted once in StoreSyncBridge so the Tasks tab, a task/plan/doc opened
// from a push, the Notifications tab and Settings all open on rows already in
// the persisted store. Screens read the store; none of them waits on these.
export function useSyncWorkspaceData(): void {
  const wsArgs = useWorkspaceArgs();
  useSyncCollection("notifications", api.notifications.list, {});
  useSyncTasks();
  useSyncPlans();
  useSyncDocs();
  useBootstrapCollection(
    "projects",
    (api as any).projects.webList,
    wsArgs === "skip" ? "skip" : workspaceStamp(wsArgs as any),
    { liveLoadingScope: "projects" },
  );
  useSyncOrgTreeFeeder();
  // Every role the viewer can see, the one home of a role's face (lib/roleRows).
  useSyncViewerRoles();
}

/** Is a workspace list still on its cold first load? True while its bootstrap
 *  floor is in flight, or before the workspace is known. Screens pair it with
 *  an empty store (`loading && rows.length === 0`) so a spinner shows only for
 *  a genuinely cold cache. */
export function useFeedLoading(
  scope: "tasks" | "plans" | "docs" | "projects",
): boolean {
  const wsSkip = useWorkspaceArgs() === "skip";
  const loading = useInboxStore((s) => !!s.liveLoading?.[scope]);
  return wsSkip || loading;
}
