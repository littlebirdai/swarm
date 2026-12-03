import {
  persistedAppServerThreads,
  appServerConversations,
} from "./transcript-pass-state.js";
import { sweepGitPlaneFleet, pollGitActivity } from "./git-plane-sweeps.js";
import { sweepWipSnapshots } from "./wip-snapshots.js";
import { managedHeartbeatSessions } from "./resume-state.js";
import { mapLimit } from "@codecast/async";
import {
  reapIdleOrphanTerminals,
  reapIdleSimulators,
  reapOrphanEngines,
} from "./orphan-reaper.js";
import { REAP_EVERY_N_FLUSHES, reaperLog } from "./orphan-reap-policy.js";
import {
  migrateLegacyPanesToFleet,
  runHibernationPass,
} from "./hibernation-pass.js";
import { log } from "./daemon-log.js";
import { heartbeatHost } from "./heartbeat-host.js";
import { currentHeartbeatSessions } from "./app-server-registry.js";

let heartbeatMaintenanceCount = 0;

const HEALTH_CHECK_EVERY_N_HEARTBEATS = 3;

export async function runBounded<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
  label = "bounded worker",
): Promise<void> {
  const describe = (item: T): string =>
    typeof item === "string"
      ? item
      : (JSON.stringify(item)?.slice(0, 200) ?? String(item));
  // One failed item is logged and the rest still run.
  await mapLimit(items, concurrency, async (item) => {
    try {
      await fn(item);
    } catch (err) {
      log(
        `${label} failed for ${describe(item)}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  });
}

// Deterministically place a session in one of `mod` buckets — used to spread the
// per-session health check across flush ticks instead of running the whole fleet
// on one tick.
export function heartbeatHealthCheckBucket(
  sessionId: string,
  mod: number,
): number {
  let h = 0;
  for (let i = 0; i < sessionId.length; i++)
    h = (h * 31 + sessionId.charCodeAt(i)) >>> 0;
  return h % mod;
}

// The slow fleet-hygiene half of the heartbeat tick — everything that may block
// for minutes and therefore must never share a guard with the liveness send.
export async function runHeartbeatMaintenance(): Promise<void> {
  const sync = heartbeatHost().syncServiceRef();
  if (!sync) return;
  // One inversion of the conversation cache serves the whole pass.
  const cache = heartbeatHost().conversationCacheRef();
  const reverse = cache
    ? heartbeatHost().buildReverseConversationCache(cache)
    : {};
  const ids = currentHeartbeatSessions(
    managedHeartbeatSessions,
    cache,
    appServerConversations,
    persistedAppServerThreads,
    reverse,
  );
  const tick = heartbeatMaintenanceCount++;

  // Self-heal pass (local): reconcile a status latched on a lost hook transition
  // against the transcript/pane. Sharded by session so only ~1/N of the fleet
  // runs each tick (every session every N ticks ≈ 90s), and bounded so the tmux
  // captures stay gentle. heartbeatHealthCheck also reconstitutes a session whose
  // tmux has vanished.
  const phase = tick % HEALTH_CHECK_EVERY_N_HEARTBEATS;
  const due = ids.filter(
    (id) =>
      heartbeatHealthCheckBucket(id, HEALTH_CHECK_EVERY_N_HEARTBEATS) === phase,
  );
  // Bounded, not serial: each reconcile may await a transcript prime after a
  // restart, and the health checks below wait for all of them.
  await runBounded(due, 4, (sessionId) =>
    heartbeatHost()
      .reconcileStatusFromTranscript(sessionId, sync, reverse)
      .catch(() => {}),
  );
  await runBounded(due, 5, (sessionId) =>
    heartbeatHost()
      .heartbeatHealthCheck(sessionId, reverse)
      .catch(() => {}),
  );

  if (Number.isFinite(REAP_EVERY_N_FLUSHES)) {
    if (tick % REAP_EVERY_N_FLUSHES !== 0)
      await runHibernationPass({}, true).catch((e) =>
        log(`[HIBERNATE] pass error: ${String(e)}`),
      );
  }
  // Conservative reap of long-idle orphan terminals — gentle (capped per pass)
  // and logged to a dedicated reaper.log. See reapIdleOrphanTerminals.
  if (tick % REAP_EVERY_N_FLUSHES === 0) {
    await reapIdleOrphanTerminals().catch((e) =>
      log(`[REAPER] pass error: ${(e as Error)?.message ?? e}`),
    );
    // Same cadence as the reaper, and deliberately after it: a session the
    // reaper just retired is not a live session the cap has to park.
    await runHibernationPass().catch((e) =>
      log(`[HIBERNATE] pass error: ${(e as Error)?.message ?? e}`),
    );
    await migrateLegacyPanesToFleet().catch((e) =>
      log(`[CC-FLEET] migration pass error: ${(e as Error)?.message ?? e}`),
    );
    // And the browser engines those agents left behind (engineReap.ts).
    await reapOrphanEngines().catch((e) =>
      reaperLog(`engine reap failed: ${(e as Error)?.message ?? e}`, false),
    );
    // And the pool simulators nobody holds (sim/reap.ts).
    await reapIdleSimulators().catch((e) =>
      reaperLog(`simulator reap failed: ${(e as Error)?.message ?? e}`, false),
    );
  }

  // Keep each session's working tree recoverable from another machine. See
  // sweepWipSnapshots.
  if (tick % heartbeatHost().WIP_SNAPSHOT_EVERY_N_FLUSHES() === 0) {
    await sweepWipSnapshots(ids).catch((e) =>
      log(`[WIP] pass error: ${(e as Error)?.message ?? e}`),
    );
  }

  // Keep every repo's origin real, fetched, and measured; un-retires wip pushes
  // when a repaired remote makes them possible again. See sweepGitPlaneFleet.
  // Runs right after the wip sweep on its own cadence so a repair this tick is
  // already usable by the next wip pass. Fetch frequency is gated inside the
  // engine (per-repo interval), so this cadence only bounds repair latency.
  if (tick % heartbeatHost().GIT_PLANE_EVERY_N_FLUSHES() === 0) {
    await sweepGitPlaneFleet(ids).catch((e) =>
      log(`[GITPLANE] pass error: ${(e as Error)?.message ?? e}`),
    );
  }

  // Reflog tail fallback: the watchers report within a second; this catches
  // anything they missed at the flush cadence. See pollGitActivity.
  await pollGitActivity().catch((e) =>
    log(`[GITACTIVITY] poll error: ${(e as Error)?.message ?? e}`),
  );
}
