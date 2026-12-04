import { claimKeyGroups } from "@codecast/client-store/follower-demand";
import type { ReplicationKeyGroup } from "@codecast/client-store/replication-key-groups";
import { useWatchEffect } from "./use-watch-effect";

export function useReplicatedKeyGroups(
  groups: readonly ReplicationKeyGroup[],
): void {
  const signature = groups.join(",");
  useWatchEffect(
    () =>
      claimKeyGroups(
        signature ? (signature.split(",") as ReplicationKeyGroup[]) : [],
      ),
    [signature],
  );
}
