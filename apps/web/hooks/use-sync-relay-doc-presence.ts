import { api } from "@codecast/convex/convex/_generated/api";
import { useContext, useMemo } from "react";
import { teamMembersOf } from "../lib/activeTeam";
import {
  RelayPresenceAvailableContext,
  RelayPresenceContext,
  type RelayPresenceClient,
} from "../lib/relay-presence-context";
import { useInboxStore } from "../store/inboxStore";
import { relayViewerUnknownIds } from "../store/relay-viewer-presence-slice";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { useWatchEffect } from "./useWatchEffect";

type SharedDocSubscription = { count: number; unsubscribe: () => void };

const docSubscriptions = new WeakMap<
  RelayPresenceClient,
  Map<string, SharedDocSubscription>
>();

export type RelayDocPresence = {
  docId: string;
  enabled: boolean;
  client: RelayPresenceClient | null;
  account: string | undefined;
  viewer: string | null;
  hub: string | null;
  tier: "member" | "shared" | null;
  denied: boolean;
  ready: boolean;
};

export function useRelayDocTarget(
  docId: string,
  enabled: boolean,
): RelayDocPresence {
  const client = useContext(RelayPresenceContext);
  const available = useContext(RelayPresenceAvailableContext);
  const account = client?.viewerAccount;
  const live = Boolean(available && enabled && client && account && docId);
  const target = useQueryNoThrow(
    api.relayGrants.docPresenceTarget,
    live ? { doc_id: docId } : "skip",
  );
  const activeTarget =
    live && target.data && target.data.viewer === account ? target.data : null;
  const viewer = activeTarget ? String(activeTarget.viewer) : null;
  const hub = activeTarget?.hub ?? null;
  const tier = activeTarget?.tier ?? null;
  const denied = live && (Boolean(target.error) || target.data === null);

  const unknownSig = useInboxStore((state) =>
    hub
      ? relayViewerUnknownIds(
          state.relayViewerPresence[docId],
          teamMembersOf(state),
        ).join(",")
      : "",
  );
  const unknownIds = useMemo(
    () => (unknownSig ? unknownSig.split(",") : []),
    [unknownSig],
  );
  const identities = useQueryNoThrow(
    api.relayGrants.docPresenceIdentities,
    hub && unknownIds.length > 0 ? { hub, user_ids: unknownIds } : "skip",
  );
  useWatchEffect(() => {
    if (!viewer || !identities.data || unknownIds.length === 0) return;
    useInboxStore
      .getState()
      .setRelayViewerIdentities(docId, viewer, unknownIds, identities.data);
  }, [docId, viewer, identities.data, unknownIds]);

  const ready = useInboxStore((state) => {
    const entry = state.relayViewerPresence[docId];
    return Boolean(
      hub && entry && entry.hub === hub && entry.status === "ready",
    );
  });

  return {
    docId,
    enabled,
    client,
    account,
    viewer,
    hub,
    tier,
    denied,
    ready,
  };
}

export function useSubscribeRelayDoc(target: RelayDocPresence) {
  const { docId, enabled, client, account, viewer, hub, tier, denied } =
    target;
  useWatchEffect(() => {
    if (!client || !account || !enabled) return;
    const store = useInboxStore.getState();
    if (denied) {
      store.setRelayViewerStatus(docId, account, "", "unknown");
      return;
    }
    if (!viewer || !hub || !tier) return;
    let map = docSubscriptions.get(client);
    if (!map) {
      map = new Map();
      docSubscriptions.set(client, map);
    }
    const key = `${docId}\0${viewer}\0${hub}`;
    let shared = map.get(key);
    if (shared) {
      shared.count += 1;
    } else {
      const entry: SharedDocSubscription = { count: 1, unsubscribe: () => {} };
      shared = entry;
      map.set(key, entry);
      store.setRelayViewerStatus(docId, viewer, hub, "connecting");
      try {
        entry.unsubscribe = client.subscribe(
          hub,
          (event) =>
            useInboxStore
              .getState()
              .applyRelayViewerEvent(docId, viewer, hub, event, Date.now()),
          (status) =>
            useInboxStore
              .getState()
              .setRelayViewerStatus(
                docId,
                viewer,
                hub,
                status === "unavailable" ? "unknown" : status,
              ),
          { batchKey: tier, terminalUnavailable: true },
        );
      } catch {
        store.setRelayViewerStatus(docId, viewer, hub, "unknown");
      }
    }
    const current = shared;
    return () => {
      current.count -= 1;
      if (current.count > 0) return;
      map.delete(key);
      current.unsubscribe();
      const state = useInboxStore.getState();
      const entry = state.relayViewerPresence[docId];
      if (entry && entry.viewer === viewer && entry.hub === hub)
        state.clearRelayViewerPresence(docId);
    };
  }, [client, account, enabled, denied, docId, viewer, hub, tier]);

}
