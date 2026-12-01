import { useConvex } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { useInboxStore } from "../store/inboxStore";
import { subscribeCoarseTick } from "./useCoarseNow";
import { useMountEffect } from "./useMountEffect";
import { useEffect } from "react";
import { useSyncInboxSessions } from "./useSyncInboxSessions";
import { useSyncTeamInboxSessions } from "./useSyncTeamInboxSessions";
import { useSyncChangeFeed } from "./use-sync-change-feed";
import { useSyncSessionDecisions } from "./useSyncSessionDecisions";
import { useSyncBuckets } from "./useSyncBuckets";
import { useSyncSessionReads } from "./useSyncSessionReads";
import { useInboxDigestCompare } from "./useInboxDigestCompare";
import { emitSyncWake } from "./syncWake";
import { useSyncMentionTasks } from "./useSyncTasks";
import { useSyncMentionDocs } from "./use-sync-docs";
import { useSyncMentionPlans } from "./useSyncPlans";
import { useSyncTeamShipFeeds } from "./useSessionShipState";

export type SyncCoreProfile = "web" | "mobile";

// THE feeder mount set (sync-convergence C5, "feeder parity"). Every client
// replica mounts this ONE hook — web in DashboardLayout, mobile in
// StoreSyncBridge — so no platform can fork which channels feed the store:
//
//   useSyncInboxSessions   the live window (useLiveInboxSessions inside it),
//                          the sessionsLiveness overlay, the recovery probes
//                          (SAME args as the subscriptions), client state,
//                          current user, bookmarks, the completeness floor
//                          (once per cold or resynced cache), the stub sweep
//   useSyncTeamInboxSessions  the team feeders, mounted per scope (they
//                          subscribe only while inbox_scope is "team")
//   useSyncChangeFeed      the sync-log applier (per-scope catch-up cursors)
//   useSyncSessionDecisions  the decision queue (the questions bucket input)
//   useSyncBuckets         labels
//   useSyncSessionReads    the viewer's per-session read marks (unread)
//   useInboxDigestCompare  the anti-entropy loop (sync-convergence C6/C7):
//                          replica digest vs the overlay's stamps, bounded
//                          heal through getInboxSessionsByIds + one probe
//
// A source guard (lib/__tests__/syncCoreParity.guard.test.ts) asserts the set
// above stays mounted here and that both platforms mount THIS hook rather
// than a hand-picked subset — the drift class this replaces (mobile mounted
// two of five feeders, so its replica computed counts from thinner data).
//
// Wake discipline: every timer-driven catch-up (the reconcile nonce, the
// recovery controllers) listens on the syncWake bus. The web profile wires
// the DOM wake source here; mobile wires AppState in StoreSyncBridge —
// backgrounding pauses everything for free (RN freezes timers), and the
// "active" transition emits the one catch-up pass the contract requires.
function watchCachedConversationAccess(convex: ReturnType<typeof useConvex>) {
  let cancelled = false;
  let running = false;
  async function check() {
    const store = useInboxStore.getState();
    const viewer = store.currentUser?._id;
    if (!viewer || cancelled || running) return;
    const ids = Object.values({ ...store.sessions, ...store.conversations })
      .filter((row) => row.user_id !== viewer && row.owner_user_id !== viewer)
      .map((row) => row._id as Id<"conversations">);
    running = true;
    try {
      for (let index = 0; index < ids.length && !cancelled; index += 100) {
        const result = await convex.query(api.conversationReads.cachedAccess, {
          ids: ids.slice(index, index + 100),
        });
        const current = useInboxStore.getState();
        if (cancelled || current.currentUser?._id !== viewer) return;
        if (result.denied.length)
          current.dropRevokedConversations(result.denied);
        for (const id of result.summary) current.dropCachedMessagesDurably(id);
      }
    } finally {
      running = false;
    }
  }
  const refresh = () => {
    void check().catch(() => {});
  };
  const stopClock = subscribeCoarseTick(10 * 60_000, refresh);
  const stopAccount = useInboxStore.subscribe((next, previous) => {
    if (next.currentUser?._id !== previous.currentUser?._id) refresh();
  });
  refresh();
  return () => {
    cancelled = true;
    stopClock();
    stopAccount();
  };
}

export function useSyncCore(profile: SyncCoreProfile): void {
  const logSnapshot =
    profile === "web" &&
    process.env.NODE_ENV === "development" &&
    process.env.VITE_INBOX_LOG_SNAPSHOT === "1";
  const convex = useConvex();
  useMountEffect(() => watchCachedConversationAccess(convex));
  const inboxRecovery = useSyncInboxSessions(logSnapshot);
  useSyncTeamInboxSessions();
  useSyncChangeFeed();
  useSyncSessionDecisions();
  useSyncBuckets();
  useSyncSessionReads();
  useInboxDigestCompare(inboxRecovery);
  // The task/doc/plan index every search's instant tier reads (Cmd-K, the
  // phone's search, @-mentions): small rows across every workspace.
  useSyncMentionTasks();
  useSyncMentionDocs();
  useSyncMentionPlans();
  // Where each session's work is on its way to production: the team's change runs and deploy records every inbox card reads.
  useSyncTeamShipFeeds();

  // eslint-disable-next-line no-restricted-syntax -- platform wake-source wiring
  useEffect(() => {
    if (profile !== "web") return;
    if (typeof document === "undefined" || typeof window === "undefined")
      return;
    const onVisible = () => {
      if (document.visibilityState === "visible") emitSyncWake();
    };
    const onFocus = () => emitSyncWake();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onFocus);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onFocus);
    };
  }, [profile]);
}
