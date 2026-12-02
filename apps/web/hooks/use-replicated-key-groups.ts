import { claimKeyGroups } from "../store/follower-demand";
import type { ReplicationKeyGroup } from "../store/replication-key-groups";
import { useWatchEffect } from "./useWatchEffect";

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
