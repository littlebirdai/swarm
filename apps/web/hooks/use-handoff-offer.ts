import { useRef } from "react";
import { toast } from "sonner";
import { useInboxStore } from "../store/inboxStore";
import { useWatchEffect } from "./useWatchEffect";

type HandoffWatch = {
  id: string | null;
  dismissed: boolean;
  implementationId: string | null;
};

const SEPARATOR = "\u0000";

function handoffSignature(state: {
  currentSessionId: string | null;
  sessions: Record<string, any>;
}): string {
  const id = state.currentSessionId;
  const row = id ? state.sessions[id] : undefined;
  if (!row) return "";
  return [
    id,
    row.inbox_dismissed_at ? "1" : "0",
    row.implementation_session?._id ?? "",
  ].join(SEPARATOR);
}

function readSignature(signature: string): HandoffWatch {
  const [id, dismissed, implementationId] = signature.split(SEPARATOR);
  return {
    id: id || null,
    dismissed: dismissed === "1",
    implementationId: implementationId || null,
  };
}

export function useHandoffOffer(): void {
  const signature = useInboxStore(handoffSignature);
  const watch = useRef<{ id: string | null; sawActive: boolean }>({
    id: null,
    sawActive: false,
  });
  useWatchEffect(() => {
    const { id, dismissed, implementationId } = readSignature(signature);
    if (watch.current.id !== id) watch.current = { id, sawActive: false };
    if (!id) return;
    if (!dismissed) {
      watch.current.sawActive = true;
      return;
    }
    if (!watch.current.sawActive || !implementationId) return;
    watch.current.sawActive = false;
    toast.info("This session was handed off to an implementation session", {
      action: {
        label: "Open",
        onClick: () =>
          useInboxStore.getState().navigateToSession(implementationId),
      },
      duration: 10_000,
    });
  }, [signature]);
}
