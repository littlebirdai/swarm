import { useCallback } from "react";
import { useQueryNoThrow } from "./use-query-no-throw";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore } from "@codecast/client-store/inbox-store";
import { useConvexSync } from "./use-convex-sync";

const api = _api as any;

// Manual session buckets + per-conversation assignments. Personal scope — no
// workspace args. One subscription feeds both collections.
export function useSyncBuckets() {
  const result = useQueryNoThrow(api.buckets.webList, {}).data;
  const syncTable = useInboxStore((s) => s.syncTable);

  useConvexSync(
    result,
    useCallback(
      (data: any) => {
        if (!data) return;
        syncTable("buckets", data.buckets ?? []);
        syncTable("bucketAssignments", data.assignments ?? []);
      },
      [syncTable],
    ),
  );
}
