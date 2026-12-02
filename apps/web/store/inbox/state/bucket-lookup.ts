import { isConvexId } from "../../../lib/entityLinks";
import type { BucketAssignmentItem } from "../../slices/buckets-and-reads-slice";

const convBucketMaps = new WeakMap<
  object,
  Record<string, string | undefined>
>();

export function convBucketMap(
  assignments: Record<string, BucketAssignmentItem>,
): Record<string, string | undefined> {
  const cached = convBucketMaps.get(assignments);
  if (cached) return cached;

  const winner: Record<string, BucketAssignmentItem> = {};
  for (const a of Object.values(assignments)) {
    const prev = winner[a.conversation_id];
    if (prev) {
      const realness = Number(isConvexId(a._id)) - Number(isConvexId(prev._id));
      if (
        realness < 0 ||
        (realness === 0 && (a.updated_at ?? 0) <= (prev.updated_at ?? 0))
      )
        continue;
    }
    winner[a.conversation_id] = a;
  }
  const map: Record<string, string | undefined> = {};
  for (const a of Object.values(winner))
    map[a.conversation_id] = a.bucket_id ?? undefined;
  convBucketMaps.set(assignments, map);
  return map;
}
