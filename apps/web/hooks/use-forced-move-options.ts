import { useCallback } from "react";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import type { FunctionReturnType } from "convex/server";
import { isConvexId, useInboxStore } from "../store/inboxStore";
import { useFencedConversation } from "./use-fenced-conversation";
import { useSyncCollection } from "./useSyncCollection";

export type MoveOptions = FunctionReturnType<
  typeof api.edgeRunLease.forcedMoveOptions
>[number];

export function useForcedMoveOptions(conversationId: string) {
  const dropAbsent = useCallback(
    (row: MoveOptions) => row._id === conversationId,
    [conversationId],
  );
  const fenced = useFencedConversation(conversationId);
  const { ready } = useSyncCollection(
    "forcedMoveOptions",
    api.edgeRunLease.forcedMoveOptions,
    fenced && isConvexId(conversationId)
      ? { conversation_id: conversationId as Id<"conversations"> }
      : "skip",
    { dropAbsent },
  );
  const options = useInboxStore(
    (s): MoveOptions | undefined => s.forcedMoveOptions[conversationId],
  );
  return { options, loaded: ready };
}
