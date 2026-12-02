import { useContext } from "react";
import { RelayPresenceContext } from "../lib/relay-presence-context";
import { relayDraftText } from "../lib/relay-draft-text";
import { useInboxStore } from "../store/inboxStore";

const CLAIM_TTL_MS = 15_000;

export type RelayDraftClaim = {
  user_id: string;
  text: string;
  how: "joint" | "composer" | "session";
};

export function useRelayDraftClaims(
  conversationId: string,
): (claims: readonly RelayDraftClaim[]) => void {
  const client = useContext(RelayPresenceContext);
  return (claims) => {
    const viewer = client?.viewerAccount;
    const entry = useInboxStore.getState().relayViewerPresence[conversationId];
    if (!client || !viewer || entry?.viewer !== viewer || !entry.hub) return;
    for (const claim of claims) {
      const text = relayDraftText(claim.text);
      if (!text) continue;
      client.publish(
        {
          v: 1,
          hub: { kind: "session", id: entry.hub },
          type: "draft_claim",
          claim: { user_id: claim.user_id, text, how: claim.how },
        },
        CLAIM_TTL_MS,
      );
    }
  };
}
