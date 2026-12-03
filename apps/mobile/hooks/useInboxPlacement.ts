import { useMemo } from "react";
import { useInboxStore } from "@codecast/client-store/inbox-store";
import { placeInboxRows } from "@codecast/client-store/inbox/view/place-inbox-rows";
import {
  sessionsWakeSig,
  pendingSendWakeSig,
} from "@codecast/client-store/inbox/state/wake-signatures";
import { teamInboxIdsOf } from "@codecast/client-store/inbox/view/inbox-membership";
import { resolveShowOld } from "@codecast/client-store/slices/client-state-slice";
import { useCoarseNow } from "@codecast/client-hooks/use-coarse-now";

/** The inbox's rows as the shared chokepoint places them (store
 *  placeInboxRows): the exact computation web runs, so the inbox, its
 *  slide-out panel and the desktop never disagree about membership or counts.
 *
 *  Wake-signature gates (web store/wakeSig.ts): the raw s.sessions and
 *  s.pendingMessages refs flip on every liveness tick and send-lifecycle
 *  write, so subscribing to them re-rendered (and re-laid-out) the whole list
 *  about once a second on an idle phone. The structural signatures stand in
 *  for them, and placement reads the latest store state on each recompute.
 *  The trust-TTL adaptation (stale "working" → needs-input) and relative
 *  times are time-driven, so a coarse clock re-runs it too. */
export function useInboxPlacement() {
  const sessionsSig = useInboxStore((s) => sessionsWakeSig(s.sessions));
  const pendingSendSig = useInboxStore((s) =>
    pendingSendWakeSig(s.pendingMessages),
  );
  const coarseNow = useCoarseNow(15_000);
  const currentSessionId = useInboxStore((s) => s.currentSessionId);
  const pendingSessionCreates = useInboxStore((s) => s.pendingSessionCreates);
  const sessionsWithQueuedMessages = useInboxStore(
    (s) => s.sessionsWithQueuedMessages,
  );
  // Same synced per-user flag web reads (clientState.ui.inbox_show_old), so
  // the phone and desktop hide the same old rows.
  const showOld = useInboxStore((s) => resolveShowOld(s.clientState.ui));
  // Scope pre-filter before the old-session partition, like web: the
  // never-prune cache holds rows from other inbox scopes and teams.
  const inboxScope = useInboxStore(
    (s) => s.clientState.ui?.inbox_scope ?? "mine",
  );
  const teamInboxIds = useInboxStore(teamInboxIdsOf);
  const meId = useInboxStore((s) => s.currentUser?._id?.toString?.() ?? null);
  const livenessHeldAt = useInboxStore((s) => s.livenessHeldAt);
  const placed = useMemo(
    () =>
      placeInboxRows(useInboxStore.getState(), {
        focusedId: currentSessionId,
        now: coarseNow,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- sessionsSig/pendingSendSig stand in for the churny refs; coarseNow drives the deadline signature
    [
      sessionsSig,
      pendingSendSig,
      inboxScope,
      meId,
      teamInboxIds,
      showOld,
      currentSessionId,
      pendingSessionCreates,
      sessionsWithQueuedMessages,
      coarseNow,
      livenessHeldAt,
    ],
  );
  return {
    placed,
    sessionsSig,
    pendingSendSig,
    coarseNow,
    currentSessionId,
    sessionsWithQueuedMessages,
  };
}
