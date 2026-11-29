import { useRef, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { ownsHandoffOffer } from "../lib/handoff-offer-window";
import {
  inboxAuthoritativeFor,
  subscribeInboxAuthority,
} from "../store/inbox-authority";
import { useInboxStore } from "../store/inboxStore";
import { useWatchEffect } from "./useWatchEffect";

type HandoffWatch = {
  id: string | null;
  dismissed: boolean;
  implementationId: string | null;
};

const SEPARATOR = "\u0000";
const OFFERED_CAP = 64;

function handoffSignature(state: {
  currentSessionId: string | null;
  viewingDismissedId: string | null;
  sessions: Record<string, any>;
}): string {
  const id = state.viewingDismissedId ?? state.currentSessionId;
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

function rememberOffer(offered: Set<string>, pair: string): boolean {
  if (offered.has(pair)) return false;
  offered.add(pair);
  if (offered.size > OFFERED_CAP) {
    const oldest = offered.values().next().value;
    if (oldest !== undefined) offered.delete(oldest);
  }
  return true;
}

export function useHandoffOffer(): void {
  const signature = useInboxStore(handoffSignature);
  const principalId = useInboxStore((s) =>
    s.currentUser?._id ? String(s.currentUser._id) : null,
  );
  const authoritativeFor = useSyncExternalStore(
    subscribeInboxAuthority,
    inboxAuthoritativeFor,
    inboxAuthoritativeFor,
  );
  const armed = principalId !== null && authoritativeFor === principalId;
  const watch = useRef<{ id: string | null; sawActive: boolean }>({
    id: null,
    sawActive: false,
  });
  const offered = useRef(new Set<string>());
  useWatchEffect(() => {
    const { id, dismissed, implementationId } = readSignature(signature);
    if (watch.current.id !== id) watch.current = { id, sawActive: false };
    if (!id || !armed) return;
    if (!dismissed) {
      watch.current.sawActive = true;
      return;
    }
    if (!watch.current.sawActive || !implementationId) return;
    watch.current.sawActive = false;
    if (!rememberOffer(offered.current, `${id}:${implementationId}`)) return;
    if (!ownsHandoffOffer(useInboxStore.getState().syncRole !== "follower"))
      return;
    toast.info("This session was handed off to an implementation session", {
      action: {
        label: "Open",
        onClick: () =>
          useInboxStore.getState().navigateToSession(implementationId),
      },
      duration: 10_000,
    });
  }, [signature, armed]);
}
