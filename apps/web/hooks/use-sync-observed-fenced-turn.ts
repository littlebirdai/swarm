import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { useCallback } from "react";
import { useInboxStore } from "../store/inboxStore";
import { entityIdArgs, useSyncCollection } from "./useSyncCollection";
import { useWatchEffect } from "./useWatchEffect";
import type { FunctionReturnType } from "convex/server";

type Feed = FunctionReturnType<typeof api.permissions.getObservedFencedTurn>;

export function FencedObservedTurnFeeder({
  conversationId,
}: {
  conversationId: Id<"conversations"> | undefined;
}) {
  const dropAbsent = useCallback(
    (row: { _id: Id<"conversations"> }) => row._id === conversationId,
    [conversationId],
  );
  const args = entityIdArgs("conversation_id", conversationId);
  const activeId = args !== "skip" ? conversationId : undefined;
  const select = useCallback(
    (turn: Feed) => {
      if (!turn || turn._id !== activeId) return [];
      const { lease_remaining_ms, ...row } = turn;
      return [
        {
          ...row,
          local_lease_deadline: performance.now() + lease_remaining_ms,
        },
      ];
    },
    [activeId],
  );
  const clear = useCallback(() => {
    if (!activeId) return;
    const store = useInboxStore.getState();
    if (store.fencedObservedTurns[activeId])
      store.dropRows("fencedObservedTurns", [activeId]);
  }, [activeId]);
  const result = useSyncCollection(
    "fencedObservedTurns",
    api.permissions.getObservedFencedTurn,
    activeId ? { conversation_id: activeId } : "skip",
    { dropAbsent, select },
  );
  useWatchEffect(() => clear, [clear]);
  useWatchEffect(() => {
    if (result.error || result.refused) clear();
  }, [clear, result.error, result.refused]);
  return null;
}
