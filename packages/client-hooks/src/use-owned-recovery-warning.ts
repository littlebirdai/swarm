import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { isConvexId, useInboxStore } from "@codecast/client-store/inbox-store";
import { useFencedConversation } from "@codecast/client-models/use-fenced-conversation";
import { useSyncCollection } from "./use-sync-collection";

export const OWNED_RECOVERY_WARNING =
  "An earlier agent process may still be running on this machine";

export function useOwnedRecoveryWarning(conversationId: string | undefined) {
  const fenced = useFencedConversation(conversationId);
  useSyncCollection(
    "ownedRecoveryWarnings",
    api.conversationStatus.getConversationLifecycle,
    fenced && conversationId && isConvexId(conversationId)
      ? { conversation_id: conversationId as Id<"conversations"> }
      : "skip",
    {
      select: (lifecycle) => [
        {
          _id: conversationId,
          device_id: lifecycle?.orphan_warning_device_id ?? null,
        },
      ],
    },
  );
  return useInboxStore((state) =>
    fenced && conversationId
      ? (state.ownedRecoveryWarnings[conversationId]?.device_id as
          | string
          | null
          | undefined)
      : undefined,
  );
}
