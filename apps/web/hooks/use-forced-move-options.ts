import { useCallback, useState } from "react";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import type { FunctionReturnType } from "convex/server";
import { isConvexId, useInboxStore } from "../store/inboxStore";
import { useFencedConversation } from "./use-fenced-conversation";
import { useServerIdentityLost } from "./useServerAuthSettled";
import { useSyncCollection } from "./useSyncCollection";

export type MoveOptions = FunctionReturnType<
  typeof api.edgeRunLease.forcedMoveOptions
>[number];

export function useForcedMoveOptions(conversationId: string) {
  const dropAbsent = useCallback(
    (row: MoveOptions) => row._id === conversationId,
    [conversationId],
  );
  const [appliedFor, setAppliedFor] = useState<string | null>(null);
  const onApplied = useCallback(
    () => setAppliedFor(conversationId),
    [conversationId],
  );
  const fenced = useFencedConversation(conversationId);
  const live = fenced && isConvexId(conversationId);
  const identityLost = useServerIdentityLost();
  if (
    (!live || identityLost || appliedFor !== conversationId) &&
    appliedFor !== null
  )
    setAppliedFor(null);
  const { ready } = useSyncCollection(
    "forcedMoveOptions",
    api.edgeRunLease.forcedMoveOptions,
    live ? { conversation_id: conversationId as Id<"conversations"> } : "skip",
    { dropAbsent, onApplied },
  );
  const options = useInboxStore(
    (s): MoveOptions | undefined => s.forcedMoveOptions[conversationId],
  );
  return {
    options,
    loaded: live && ready && !identityLost && appliedFor === conversationId,
  };
}
