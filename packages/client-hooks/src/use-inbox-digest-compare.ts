import { useWatchEffect } from "./use-watch-effect";
import { useConvex } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore } from "@codecast/client-store/inbox-store";
import {
  createInboxDigestComparer,
  createInboxDigestDevHandle,
  INBOX_COMPARE_TICK_MS,
  type InboxDigestComparer,
  type InboxDigestComparerIO,
} from "@codecast/client-models/inbox-digest-compare";
import { syncMetaKey } from "./reconcile-crawl";
import {
  applyMineLivenessPayload,
  inboxCrawlWsKey,
} from "./use-sync-inbox-sessions";
import { batchGet } from "./use-sync-change-feed";
import { subscribeCoarseTick } from "./use-coarse-now";
import { track } from "@codecast/analytics/track";
import { getClientHooksRuntime } from "./runtime";

// The anti-entropy loop's mount (sync-convergence C6/C7): one comparer per
// replica, ticking on the SHARED coarse clock (useCoarseNow's fan-out — no
// feeder owns a private interval, C5). Part of the useSyncCore profile so
// web, desktop and mobile all run it — the drift metric is only meaningful
// when every platform reports. The IO surface it gets is the EXISTING
// recovery path: the sync-log hydration fetch (batchGet over
// getInboxSessionsByIds) for missing bodies, applied through the one heal
// applier, and one sessionsLiveness `_probe` applied through the one overlay
// applier — never a working-set refetch, never a store write outside
// syncTable's pending filter. `track` is the analytics sink every other sync
// metric uses, and the client runtime names the platform ("mobile" on the
// phone). `io` overrides any part of that surface; the simulator's legacy
// suites use it to collect telemetry and run heals by hand.
export function startInboxDigestCompare(
  convex: { query: (fn: any, args: any) => Promise<any> },
  subscribeTick: (
    intervalMs: number,
    fn: () => void,
  ) => () => void = subscribeCoarseTick,
  io: Partial<InboxDigestComparerIO> = {},
): { comparer: InboxDigestComparer; dispose: () => void } {
  const crawlMetaKeyFor = (meId: string | null) =>
    meId ? syncMetaKey("sessions", inboxCrawlWsKey(meId)) : null;
  const subscriptionHealthy = io.subscriptionHealthy ?? (() => true);
  const comparer = createInboxDigestComparer({
    platform: getClientHooksRuntime().analyticsPlatform(),
    track,
    crawlMetaKeyFor,
    fetchByIds: async (ids) => {
      const rows = await batchGet(convex, "sessions", ids);
      useInboxStore.getState().applyHealedSessions(ids, rows);
    },
    probeOverlay: async () => {
      applyMineLivenessPayload(
        await convex.query(api.inboxLiveness.sessionsLiveness, {
          _probe: Date.now(),
        }),
      );
    },
    ...io,
    subscriptionHealthy,
  });
  // Dev console handle (same convention as __inboxStore): the read-only
  // diagnostics live in the compare module (an allowed reader of the stamp
  // buffer); this mount only adds the two IO peeks and attaches it.
  const dev =
    process.env.NODE_ENV !== "production"
      ? createInboxDigestDevHandle(
          comparer,
          crawlMetaKeyFor,
          subscriptionHealthy,
        )
      : null;
  if (dev && typeof window !== "undefined") {
    (window as any).__inboxDigest = {
      ...dev,
      /** One raw overlay execution, as the server ships it (nothing applied). */
      overlay: () =>
        convex.query(api.inboxLiveness.sessionsLiveness, {
          _probe: Date.now(),
        }),
      /** The server's current rows for ids (read only; nothing applied). */
      peek: (ids: string[]) => batchGet(convex, "sessions", ids),
    };
  }
  const unsubscribe = subscribeTick(INBOX_COMPARE_TICK_MS, () => {
    try {
      const outcome = comparer.tick(useInboxStore.getState());
      dev?.logOutcome(outcome);
    } catch (err) {
      console.warn("[inboxDigest] tick failed", err);
    }
  });
  return {
    comparer,
    dispose: () => {
      unsubscribe();
      comparer.dispose();
    },
  };
}

export function useInboxDigestCompare({
  recoverLiveness,
  isLivenessHealthy,
}: {
  recoverLiveness: () => Promise<boolean>;
  isLivenessHealthy: () => boolean;
}): void {
  const convex = useConvex();
  useWatchEffect(
    () =>
      startInboxDigestCompare(convex, subscribeCoarseTick, {
        subscriptionHealthy: isLivenessHealthy,
        probeOverlay: async () => {
          await recoverLiveness();
        },
      }).dispose,
    [convex, isLivenessHealthy, recoverLiveness],
  );
}
