import { sessionProcessCache } from "./transcript-pass-state.js";
import { readFileHead } from "./transcript-file-head.js";
import { lastSentAgentStatus } from "./turn-markers.js";
import { brakeSampleOf } from "./host-memory-brake.js";
import * as fs from "fs";
import * as path from "path";
import { isAgentCommand } from "./processTable.js";
import {
  governor,
  sampleLoad,
  describeLoad,
  readGovernorState,
  writeGovernorState,
} from "./loadGovernor.js";
import { deviceId } from "./remote/device.js";
import { SyncService } from "./syncService.js";
import { atomicWriteFile } from "./atomicWrite.js";
import {
  AwakeIdleClock,
  captureProcessSnapshot,
  collectSessionResources,
  decodeAwakeIdleSnapshot,
  formatResourcesLog,
  restorableAwakeIdle,
  nextAwakeIdleMs,
  shouldReportMetrics,
  stableAgentStartedAt,
  type ReportedMetrics,
  type SessionResources,
} from "./resourceMonitor.js";
import { collectMachineResources } from "./systemResources.js";
import {
  setBackgroundSessions,
  setGovernorBackground,
  isDeliveryHeld,
} from "./backgroundPriority.js";
import { CLAUDE_UUID_RE } from "./resumeCommand.js";
import { defaultConfigDir } from "./config/configDir.js";
import { log } from "./daemon-log.js";
import { findSessionFile } from "./session-file-index.js";
import { heartbeatHost } from "./heartbeat-host.js";
import { runBounded } from "./heartbeat-maintenance.js";

const CONFIG_DIR = defaultConfigDir();

const latestSessionResources = new Map<string, SessionResources>();

export const RESOURCE_MONITOR_INTERVAL_MS = 30_000;

// The load governor (loadGovernor.ts). The server names this machine's
// unattended sessions with each accepted resource report; the governor picks
// which of them to confine to background priority from their last measured CPU.
// Seeded from the last daemon's state file, so a restart under load throttles
// at once instead of waiting a report cycle for the server's answer.
let unattendedHere: string[] = (() => {
  const last = readGovernorState();
  return last && Date.now() - last.at < 10 * 60_000 ? last.unattended : [];
})();

async function applyGovernorBackground(): Promise<void> {
  await setGovernorBackground(governor.confined);
}

export async function governorTick(): Promise<void> {
  const confinedBefore = governor.confined.length;
  // A session a message is going into is not a candidate: it is out of the cage until its hold lapses.
  const candidates = unattendedHere.filter((id) => !isDeliveryHeld(id));
  const { before, after } = sampleLoad(
    candidates.map((id) => ({
      id,
      cpu: latestSessionResources.get(id)?.cpu ?? 0,
    })),
  );
  writeGovernorState(unattendedHere);
  const confined = governor.confined.length;
  if (before === after && confined === confinedBefore) return;
  log(
    `[GOVERNOR] ${before} -> ${describeLoad()}; ${confined} of ${unattendedHere.length} unattended sessions at background priority${after === "over" ? ", starts held" : ""}`,
  );
  await applyGovernorBackground();
  // A fresh process list, so the change reaches agents started since the last tick.
  if (confined > confinedBefore) await collectResourceSnapshot();
}

// Sleep-aware idle accounting. We accumulate idle time per session only across
// ticks where the machine was awake, so a closed-lid gap never makes a frozen
// session look "idle for hours" the moment it wakes. A session's counter resets
// to 0 on a working status; see nextAwakeIdleMs for why CPU alone only pauses it.
// The counters are written to disk after each tick and read back on the first
// tick of the next daemon, so a restart does not start every session at zero.
const sessionAwakeIdleMs = new AwakeIdleClock();

const AWAKE_IDLE_SNAPSHOT_FILE = path.join(CONFIG_DIR, "awake-idle.json");

// Last metrics actually pushed per session, so shouldReportMetrics can skip
// re-reporting idle, unchanged sessions every tick (see resourceMonitor.ts).
export const lastReportedMetrics = new Map<string, ReportedMetrics>();

let lastResourceTickAt = 0;

// A gap larger than this between resource ticks means the daemon was suspended
// (sleep) or stalled — either way that interval is not real awake-idle time.
const RESOURCE_TICK_SLEEP_GAP_MS = RESOURCE_MONITOR_INTERVAL_MS * 2.5;

// Each session's transcript size, the activity fact the awake-idle snapshot
// records and the restore compares (restorableAwakeIdle). A session without a
// transcript of its own (none indexed, or opencode's shared database) reports
// undefined, which both sides read as "unknown". Stats run in parallel and off
// the tick; one missing file is one undefined, not a failed snapshot.
async function transcriptSizes(
  sessionIds: string[],
): Promise<Map<string, number | undefined>> {
  const out = new Map<string, number | undefined>();
  await Promise.all(
    sessionIds.map(async (sessionId) => {
      const file = findSessionFile(sessionId, { staleOk: true });
      if (!file || file.agentType === "opencode") {
        out.set(sessionId, undefined);
        return;
      }
      try {
        out.set(sessionId, (await fs.promises.stat(file.path)).size);
      } catch {
        out.set(sessionId, undefined);
      }
    }),
  );
  return out;
}

export function getSessionAwakeIdleMs(sessionId: string): number {
  return sessionAwakeIdleMs.get(sessionId);
}

let resourceCollectionInFlight = false;

export async function collectResourceSnapshot(): Promise<void> {
  if (
    resourceCollectionInFlight ||
    !["darwin", "linux"].includes(process.platform)
  )
    return;
  resourceCollectionInFlight = true;
  try {
    await collectResourceSnapshotNow();
  } finally {
    resourceCollectionInFlight = false;
  }
}

let processCaptureFailing = false;

async function collectResourceSnapshotNow(): Promise<void> {
  await heartbeatHost().ensureTmuxCarriesSessionIds();

  // Sessions whose cached pid is borrowed rather than owned (a Codex subagent
  // thread shares its parent's process): they must not be credited with a subtree
  // that isn't theirs, or the parent's usage lands in the fleet total once per
  // child. Fails OPEN — an undecided session keeps reporting, since the cost is a
  // transiently double-counted tree rather than a lost liveness signal.
  const sharedPidSessions = await heartbeatHost().classifySharedPidSessions([
    ...sessionProcessCache.keys(),
  ]);
  // Read after the await: the cache moves while the classification runs.
  const sessionPids = new Map<string, number>();
  for (const [sessionId, info] of sessionProcessCache)
    sessionPids.set(sessionId, info.pid);

  try {
    const collectionStartedAt = Date.now();
    const processSnapshot = await captureProcessSnapshot().catch((err) => {
      // Logged once per outage: a lost process list blanks the Resources page's usage and moves.
      if (!processCaptureFailing)
        log(
          `[RESOURCES] Process details unavailable after ${Date.now() - collectionStartedAt}ms: ${String(err)}`,
        );
      processCaptureFailing = true;
      return undefined;
    });
    if (processSnapshot && processCaptureFailing) {
      processCaptureFailing = false;
      log(
        `[RESOURCES] Process details back after ${Date.now() - collectionStartedAt}ms`,
      );
    }
    const machine = await collectMachineResources(
      deviceId(),
      processSnapshot,
      sessionPids,
    );
    machine.collectionDurationMs = Date.now() - collectionStartedAt;
    machine.sample.governor = governor.level;
    heartbeatHost()
      .heartbeatSupervisor()
      .observeHostMemory(brakeSampleOf(machine.sample));
    const syncServiceRef = heartbeatHost().syncServiceRef();
    const machineReport = syncServiceRef
      ? syncServiceRef
          .reportMachineResources(machine)
          .then(async (r) => {
            if (r?.unattended_sessions) {
              unattendedHere = r.unattended_sessions;
              await applyGovernorBackground();
            }
            if (r?.background_sessions)
              await setBackgroundSessions(r.background_sessions);
          })
          .catch((err) =>
            log(`[RESOURCES] Machine report failed: ${String(err)}`, "debug"),
          )
      : Promise.resolve();
    if (!processSnapshot) {
      await machineReport;
      return;
    }
    const agentPids = new Set(sessionPids.values());
    heartbeatHost()
      .processLineage()
      .observe(
        processSnapshot,
        (p) => agentPids.has(p.pid) || isAgentCommand(p.command ?? ""),
      );
    heartbeatHost()
      .processLineage()
      .save(heartbeatHost().PROCESS_LINEAGE_FILE())
      .catch((err) =>
        log(`[RESOURCES] process lineage not saved: ${String(err)}`, "debug"),
      );
    const resources = await collectSessionResources(
      sessionPids,
      sharedPidSessions,
      processSnapshot,
    );
    latestSessionResources.clear();
    for (const [sessionId, r] of resources) {
      latestSessionResources.set(sessionId, r);
    }

    // Advance per-session awake-idle counters. Skip the very first tick, wake
    // grace, and any oversized gap (sleep/stall) so suspended time is excluded.
    const now = Date.now();
    const elapsed = lastResourceTickAt > 0 ? now - lastResourceTickAt : 0;
    const sleepSkip =
      lastResourceTickAt === 0 ||
      heartbeatHost().isInWakeGrace() ||
      elapsed > RESOURCE_TICK_SLEEP_GAP_MS;
    if (lastResourceTickAt === 0) {
      // Restore BEFORE the loop below stores anything: the first tick writes a
      // live counter for every session it collects, and a live value outranks
      // a restored one, so a restore that lands after this loop is discarded
      // for the whole collected fleet (102 of 102 on 2026-09-19 20:09Z; ct-52784).
      // The read is awaited, not synchronous, so the loop budget guard is
      // satisfied and the event loop stays free while it runs.
      try {
        const snapshot = decodeAwakeIdleSnapshot(
          await fs.promises.readFile(AWAKE_IDLE_SNAPSHOT_FILE, "utf-8"),
          now,
        );
        if (snapshot)
          sessionAwakeIdleMs.restore(
            restorableAwakeIdle(
              snapshot,
              await transcriptSizes([...snapshot.idle.keys()]),
            ),
            now,
          );
      } catch {
        /* no snapshot yet, or unreadable: start from zero */
      }
    }
    lastResourceTickAt = now;

    for (const [sessionId, r] of resources) {
      sessionAwakeIdleMs.set(
        sessionId,
        nextAwakeIdleMs({
          prevIdleMs: sessionAwakeIdleMs.previous(sessionId, now),
          cpu: r.cpu,
          status: lastSentAgentStatus.get(sessionId),
          elapsedMs: elapsed,
          sleepSkip,
          // Never accrue idle time on a cpu=0 we zeroed ourselves — see
          // nextAwakeIdleMs. Before the dedupe a borrower inherited the parent's
          // real CPU, so a busy parent kept resetting this; now nothing would, and
          // the row would drift into the Sessions page's bulk-kill bucket.
          sharesRootPid: r.sharesRootPid,
        }),
      );
    }
    // Drop counters for sessions whose process tree is gone (no longer collected).
    sessionAwakeIdleMs.prune(new Set(resources.keys()), now);
    try {
      atomicWriteFile(
        AWAKE_IDLE_SNAPSHOT_FILE,
        sessionAwakeIdleMs.encode(
          now,
          await transcriptSizes(sessionAwakeIdleMs.sessionIds(now)),
        ),
        { mode: 0o644 },
      );
    } catch {}
    for (const sessionId of lastReportedMetrics.keys()) {
      if (!resources.has(sessionId)) lastReportedMetrics.delete(sessionId);
    }

    // Push metrics for every live session here (not only resume-managed ones),
    // so the Sessions page sees fresh metrics — and thus liveness — for anything
    // with a real process tree, including sessions reporting a "stopped" status.
    //
    // Bounded concurrency: firing one mutation per session at once (a burst of N
    // simultaneous POSTs for N live sessions, every tick) saturates the daemon's
    // outbound connection pool and file descriptors, starving the message-sync
    // mutations of sockets so they hang to their 60s timeout while the backend is
    // actually idle. A small worker pool caps in-flight metric requests so syncs
    // always have headroom.
    //
    // The pool runs beside the tick, never inside it: under load these writes
    // took most of a minute, and the tick's in-flight guard then held back the
    // next machine report with them. A machine report older than
    // RESOURCE_STALE_MS refuses every resource offload, which is the move an
    // overloaded laptop needs (2026-11-08: ticks every 86s median, 22 of 50
    // gaps over two minutes at load 600). A tick that finds the last pool still
    // running skips its own; the next one reports the newer values.
    const metricsSync = heartbeatHost().syncServiceRef();
    if (metricsSync && !sessionMetricsInFlight) {
      sessionMetricsInFlight = true;
      void pushSessionMetrics(metricsSync, resources, now)
        .catch((err) =>
          log(`[RESOURCES] metrics push failed: ${String(err)}`, "debug"),
        )
        .finally(() => {
          sessionMetricsInFlight = false;
        });
    }

    await machineReport;
  } catch (err) {
    log(
      `[RESOURCES] Collection failed: ${err instanceof Error ? err.message : String(err)}`,
      "warn",
    );
  }
}

let sessionMetricsInFlight = false;

async function pushSessionMetrics(
  sync: SyncService,
  resources: Map<string, SessionResources>,
  now: number,
): Promise<void> {
  let metricsReported = 0;
  let metricsSkipped = 0;
  await runBounded(
    [...resources.entries()],
    4,
    async ([sessionId, r]) => {
      const agentPid = sessionProcessCache.get(sessionId)?.pid;
      const status = lastSentAgentStatus.get(sessionId);
      // Skip flat, idle, recently-reported sessions: this is what keeps the
      // per-tick write burst proportional to ACTIVE sessions rather than the
      // whole fleet, leaving socket headroom for message sync.
      // Hold the previously reported start across ps's one-second
      // resolution, so only a real restart changes the value we send.
      const agentStartedAt = stableAgentStartedAt(
        r.agentStartedAt,
        lastReportedMetrics.get(sessionId)?.agentStartedAt,
      );
      if (
        !shouldReportMetrics({
          cur: {
            cpu: r.cpu,
            memory: r.memory,
            pidCount: r.pidCount,
            agentPid,
            agentStartedAt,
          },
          prev: lastReportedMetrics.get(sessionId),
          status,
          now,
        })
      ) {
        metricsSkipped++;
        return;
      }
      metricsReported++;
      lastReportedMetrics.set(sessionId, {
        cpu: r.cpu,
        memory: r.memory,
        pidCount: r.pidCount,
        agentPid,
        agentStartedAt,
        at: now,
      });
      await sync
        .reportSessionMetrics(
          sessionId,
          r.cpu,
          r.memory,
          r.pidCount,
          agentPid,
          sessionAwakeIdleMs.get(sessionId),
          agentStartedAt,
        )
        .catch(() => {});
    },
    "Metrics worker",
  );
  if (resources.size > 0) {
    log(
      `[RESOURCES] metrics reported=${metricsReported} skipped=${metricsSkipped} (${resources.size} sessions)`,
    );
    log(`[RESOURCES] ${formatResourcesLog(resources)}`, "debug");
  }
}

export const LIVENESS_RECONCILE_INTERVAL_MS = 120_000;

export async function reconcileSessionLiveness(
  platform = process.platform,
): Promise<void> {
  if (!heartbeatHost().syncServiceRef()) return;
  await (
    await heartbeatHost().ensureSessionProcess()
  ).runReconcileNow(platform);
}

export function resolveSessionId(filePath: string): string {
  const name = path.basename(filePath, ".jsonl");
  if (CLAUDE_UUID_RE.test(name)) return name;
  const parts = filePath.split(path.sep);
  if (parts.includes("subagents")) return name;
  try {
    const head = readFileHead(filePath, 4096);
    const m = head.match(
      /"sessionId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i,
    );
    if (m) return m[1];
  } catch {}
  return name;
}
