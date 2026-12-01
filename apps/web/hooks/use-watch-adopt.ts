import { useCallback } from "react";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import type { FunctionReturnType } from "convex/server";
import { isConvexId, useInboxStore } from "../store/inboxStore";
import { useConvexSync } from "./useConvexSync";
import { useQueryNoThrow } from "./useQueryNoThrow";

type AdoptOptions = FunctionReturnType<typeof api.sessionAdopt.getAdoptState>;

export function useWatchAdopt(conversationId: Id<"conversations">) {
  const { data } = useQueryNoThrow(
    api.sessionAdopt.getAdoptState,
    isConvexId(conversationId) ? { conversation_id: conversationId } : "skip",
  );
  useConvexSync(
    data,
    useCallback((row: AdoptOptions) => {
      useInboxStore.getState().syncTable("watchAdoptOptions", [row]);
    }, []),
  );
  return useInboxStore(
    (store): AdoptOptions | undefined =>
      store.watchAdoptOptions[conversationId],
  );
}
