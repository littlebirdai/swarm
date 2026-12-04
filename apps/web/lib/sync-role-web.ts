import { detailAuthorityReader } from "./detail-authority-client";
import { useSyncExternalStore } from "react";
import { useAuthPrincipal } from "./authPrincipal";
import { isWindowStoreActive, subscribeWindowStoreStart } from "./windowRole";
import { useInboxStore } from "../store/inboxStore";
import { startSyncReplication } from "../store/sync-replication";
import { useWatchEffect } from "../hooks/useWatchEffect";

export function useWebSyncReplication(eligible: boolean): void {
  const { principalId } = useAuthPrincipal();
  const floor = useInboxStore((state) => state.syncLogFloorEpoch);
  const memoryOnly = useInboxStore((state) => state.cacheMemoryOnly);
  const active = useSyncExternalStore(
    subscribeWindowStoreStart,
    isWindowStoreActive,
    () => true,
  );
  useWatchEffect(() => {
    if (active)
      return startSyncReplication({
        eligible: eligible && !memoryOnly,
        principalId,
        detailAuthority: principalId
          ? detailAuthorityReader(principalId)
          : undefined,
      });
  }, [active, eligible, principalId, floor, memoryOnly]);
}
