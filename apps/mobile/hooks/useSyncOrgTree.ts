import { useInboxStore } from "@codecast/client-store/inbox-store";
import { windowOrgTree } from "@codecast/client-store/org-slice";
import { useSyncOrgTreeFull } from "@codecast/client-hooks/use-sync-org-tree";
import type { OrgTree } from "@codecast/org/org-types";

// The org tree for the active workspace (the store's workspace mirror, as on
// web), fed into the shared store.
export function useSyncOrgTree() {
  // The persisted user record names the viewer on the first frame, so the
  // cached tree paints before getCurrentUser answers.
  const meId = useInboxStore((s) =>
    s.currentUser?._id ? String(s.currentUser._id) : null,
  );
  const state = useSyncOrgTreeFull();
  const tree = useInboxStore(windowOrgTree) as OrgTree | null;
  return { tree, meId, ...state };
}
