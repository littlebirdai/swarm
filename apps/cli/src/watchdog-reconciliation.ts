import {
  type HookStatusData,
  type PendingMessages,
} from "./transcript-pass-state.js";
import { resumeFatalReasons } from "./resume-state.js";
import { resolveLiveTmuxTarget } from "./resume-live-target.js";
import { autoResumeSession } from "./auto-resume.js";
import { transcriptLastFailure } from "./transcript-pass-support.js";
import type { ConversationCache } from "./daemon-commands/dependencies.js";
import {
  AGENT_STATUS_DIR,
  type HookStatusWire,
  normalizeHookStatus,
} from "./hook-status-ingress.js";
import * as fs from "fs";
import * as path from "path";
import { governor } from "./loadGovernor.js";
import { SessionWatcher } from "./sessionWatcher.js";
import { STATUSLINE_STAMP_DIR } from "./statuslineHook.js";
import {
  getSyncRecord,
  findUnsyncedFilesAsync,
  type SyncRecord,
} from "./syncLedger.js";
import { SyncService } from "./syncService.js";
import type { TranscriptWatcherHandoffHost } from "@codecast/transcript-ingest";
import { type RetryQueue } from "@codecast/transcript-ingest/retry-queue";
import {
  isTranscriptFileInSyncScope,
  performReconciliation,
  repairDiscrepancies,
} from "./reconciliation.js";
import { watchDirFilter } from "./syncScope.js";
import { hasTmux } from "./tmux.js";
import { type Config } from "./config/types.js";
import { defaultConfigDir } from "./config/configDir.js";
import { type TitleCache } from "./titleCache.js";
import { log, logError, logWarn } from "./daemon-log.js";
import { watchdogHost } from "./watchdog-host.js";
import { turnClaims } from "./stale-session-revive.js";

// ---- Tier 3: warm pool selection (pure policy, unit-tested) ----
// Only an ACTIVE recent session whose agent has DIED is a warm candidate. The
// recency window is deliberately short and mirrors the watchdog's idle-stale cutoff:
// once a session has been idle long enough to be marked completed it is no longer
// "hot", and re-warming it would resurrect work the user (or the agent) finished.
// Circuit-broken and fatally-failed sessions are excluded so we never pile resume
// attempts onto something that's already failing.
export const WARM_POOL_ACTIVE_STATUSES = new Set([
  "idle",
  "working",
  "thinking",
  "connected",
]);

export interface WarmCandidate {
  sessionId: string;
  status: string; // last hook status for the session
  tsMs: number; // when that status was observed (ms epoch)
  agentAlive: boolean; // is a live agent already attached?
  fatal: boolean;
}

export function selectSessionsToWarm(
  candidates: WarmCandidate[],
  nowMs: number,
  opts: { recencyWindowMs: number; cap: number },
): string[] {
  if (opts.cap <= 0) return [];
  return candidates
    .filter((c) => WARM_POOL_ACTIVE_STATUSES.has(c.status))
    .filter((c) => nowMs - c.tsMs <= opts.recencyWindowMs)
    .filter((c) => !c.agentAlive) // already warm — nothing to do
    .filter((c) => !c.fatal) // unrecoverable — don't try
    .sort((a, b) => b.tsMs - a.tsMs) // most-recently-active first
    .slice(0, opts.cap)
    .map((c) => c.sessionId);
}

// The daemon's sync state a transcript pass runs against.
export interface TranscriptSyncDeps {
  config: Config;
  syncService: SyncService;
  conversationCache: ConversationCache;
  retryQueue: RetryQueue;
  pendingMessages: PendingMessages;
  titleCache: TitleCache;
  updateState: () => void;
}

export interface WatchdogDependencies extends TranscriptSyncDeps {
  watcher: SessionWatcher;
  handoff: TranscriptWatcherHandoffHost;
  syncStaleCursorTranscript: (filePath: string) => Promise<void>;
}

// Out-of-band updater for the Codecast desktop app: Squirrel.Mac's in-app
// auto-update is wedged on macOS 26 (launchd never runs its ShipIt helper), so
// the daemon — which updates over a Squirrel-independent channel — finishes the
// job. Gated on config (opt-out) and guarded against disrupting a running app.
export function maybeUpdateDesktopApp(syncService: SyncService): void {
  const config = watchdogHost().readConfig();
  if (config?.desktop_auto_update === false) return;
  // Pull the server-pinned floor: when the installed app is below it,
  // checkForDesktopUpdate applies even while the app is running so always-open
  // clients converge (the routine, unpinned path only swaps when the app is
  // closed). Mirrors checkForForcedUpdate's min_cli_version handling.
  void (async () => {
    let minVersion: string | null = null;
    try {
      minVersion = await syncService.getMinDesktopVersion();
    } catch {}
    const { checkForDesktopUpdate } = await import("./desktopUpdate.js");
    await checkForDesktopUpdate((msg) => log(msg), {
      minVersion,
      warn: (msg) => logWarn(msg),
    });
  })().catch(() => {});
}

async function logHealthReport(
  retryQueue: RetryQueue,
  config: Config,
): Promise<void> {
  const claudeProjectsDir = path.join(
    process.env.HOME || "",
    ".claude",
    "projects",
  );
  const unsyncedFiles = await findUnsyncedFilesAsync(
    claudeProjectsDir,
    undefined,
    (filePath, observation) =>
      isTranscriptFileInSyncScope(filePath, config, observation?.cwd),
    watchDirFilter,
    { dirs: "claudeWatch", files: "jsonl" },
  );
  const droppedCount = retryQueue.getDroppedOperationCount();
  const queueSize = retryQueue.getLogicalQueueSize();

  if (unsyncedFiles.length > 0 || droppedCount > 0 || queueSize > 10) {
    logWarn(
      `Health: ${unsyncedFiles.length} pending files, ${droppedCount} dropped ops, ${queueSize} in retry queue`,
    );
  }
  for (const line of stuckTranscriptLines(unsyncedFiles, Date.now()))
    logWarn(line.message, line.sessionId);
}

const STUCK_TRANSCRIPT_REPORT_MS = 10 * 60_000;

const STUCK_TRANSCRIPT_REPORT_MAX = 5;

/** One line per transcript the hourly count calls pending for longer than
 *  ten minutes: which session, since when, and the last reason its pass
 *  failed. The count alone ("1 pending files" three hours running, 2026-11-05)
 *  left nothing to tell a slow file from a wedged one. */
export function stuckTranscriptLines(
  files: string[],
  now: number,
  record: (
    file: string,
  ) => Pick<
    SyncRecord,
    "lastSyncedAt" | "lastSyncedPosition"
  > | null = getSyncRecord,
  failures: ReadonlyMap<
    string,
    { at: number; reason: string }
  > = transcriptLastFailure,
): Array<{ sessionId: string; message: string }> {
  const lines: Array<{ sessionId: string; message: string }> = [];
  for (const file of files) {
    const rec = record(file);
    if (
      !rec?.lastSyncedAt ||
      now - rec.lastSyncedAt < STUCK_TRANSCRIPT_REPORT_MS
    )
      continue;
    const sessionId = path.basename(file, ".jsonl");
    const failure = failures.get(sessionId);
    const why = failure
      ? `last failure ${new Date(failure.at).toISOString()}: ${failure.reason}`
      : "no pass failure recorded";
    lines.push({
      sessionId,
      message: `Sync stuck: session ${sessionId} unsynced since ${new Date(rec.lastSyncedAt).toISOString()} at byte ${rec.lastSyncedPosition}; ${why}`,
    });
    if (lines.length >= STUCK_TRANSCRIPT_REPORT_MAX) break;
  }
  return lines;
}

export function startReconciliation(
  syncService: SyncService,
  retryQueue: RetryQueue,
  conversationCache: ConversationCache,
  config: Config,
): NodeJS.Timeout {
  log("Reconciliation scheduler started (runs every hour)");

  const pass = async (label: string) => {
    try {
      await logHealthReport(retryQueue, config);
      const result = await performReconciliation(
        syncService,
        (msg, level) => log(msg, level || "info"),
        conversationCache,
        50,
        config,
      );
      if (result.discrepancies.length === 0) return;
      logWarn(
        `Reconciliation found ${result.discrepancies.length} discrepancies`,
      );
      // Auto-repair by resetting positions
      const repaired = await repairDiscrepancies(result.discrepancies, log);
      log(`Reconciliation: Reset ${repaired} sessions for re-sync`);
      // repairDiscrepancies only rewinds positions; the byte-push is normally
      // watcher-driven, so a silent post-sleep watcher would leave the reset files
      // sitting unsynced. Drive the sweep directly: this is what makes reconciliation
      // a real watcher-independent backstop rather than one that also waits on the watcher.
      if (repaired > 0)
        await watchdogHost().pushUnsyncedFilesHandler()?.("Reconciliation");
    } catch (err) {
      logError(
        `${label} failed`,
        err instanceof Error ? err : new Error(String(err)),
      );
    }
  };

  // The first pass waits five minutes, so the daemon settles first.
  setTimeout(() => void pass("Initial reconciliation"), 5 * 60 * 1000);
  return setInterval(() => {
    if (watchdogHost().readDaemonState()?.authExpired) return;
    void pass("Reconciliation");
  }, watchdogHost().RECONCILIATION_INTERVAL_MS());
}

// Tier 3 warm pool. Opt-in via config.warm_pool_size (default 0 = off). Re-resumes
// the N most-recently-active sessions whose agent has died, so a follow-up lands on a
// live agent instead of a cold boot. Reuses autoResumeSession in resume-only mode
// (empty content) — and autoResumeSession self-guards against duplicating a live
// agent, so a stale aliveness read here can only cost a cheap no-op, never a double
// spawn. Bounded by cap and a short recency window; runs at the end of the watchdog
// tick, after stale status files are reaped, so just-completed sessions are excluded.
const WARM_POOL_RECENCY_WINDOW_MS = 15 * 60 * 1000;

/**
 * Every hook status record on disk, read off the loop. The watchdog's stale
 * sweep, the warm pool and the hourly cleanup all iterate this directory; a
 * sync readdir plus a read per file held the loop once per pass with a few
 * hundred live sessions. A corrupt record reports `data: null`; a file that
 * vanished between the listing and the read is skipped. `dir` is a parameter
 * because AGENT_STATUS_DIR is fixed from HOME at import, so tests pass a temp dir.
 */
/**
 * The statusline script's per-session stamps (statuslineHook.ts). They used to
 * live in $TMPDIR, where the system swept them; under ~/.codecast nothing does,
 * and a machine that runs agents all day would otherwise keep one tiny file per
 * session forever. Dropping a live session's stamp costs it one re-render, so
 * the same one-hour cutoff as the status files above is safe.
 */
export async function sweepStatusLineStamps(cutoff: number): Promise<void> {
  const dir = path.join(defaultConfigDir(), STATUSLINE_STAMP_DIR);
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return;
  }
  await watchdogHost().runBounded(
    names,
    16,
    async (name) => {
      const filePath = path.join(dir, name);
      try {
        const st = await fs.promises.lstat(filePath);
        if (!st.isFile() || st.mtimeMs >= cutoff) return;
        await fs.promises.unlink(filePath);
      } catch {
        // A stamp that vanished under us, or one we cannot read, is not our
        // problem: the script rewrites its own on the next render.
      }
    },
    "Statusline stamp sweep",
  );
}

export async function readAgentStatusFiles(dir = AGENT_STATUS_DIR): Promise<
  Array<{
    sessionId: string;
    filePath: string;
    mtimeMs: number;
    data: HookStatusData | null;
  }>
> {
  let names: string[];
  try {
    names = (await fs.promises.readdir(dir)).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  const out: Array<{
    sessionId: string;
    filePath: string;
    mtimeMs: number;
    data: HookStatusData | null;
  }> = [];
  await watchdogHost().runBounded(
    names,
    16,
    async (name) => {
      const filePath = path.join(dir, name);
      let mtimeMs: number;
      let raw: string;
      try {
        mtimeMs = (await fs.promises.stat(filePath)).mtimeMs;
        raw = await fs.promises.readFile(filePath, "utf-8");
      } catch {
        return;
      }
      let data: HookStatusData | null = null;
      try {
        data = normalizeHookStatus(JSON.parse(raw) as HookStatusWire);
      } catch {
        data = null;
      }
      out.push({
        sessionId: path.basename(name, ".json"),
        filePath,
        mtimeMs,
        data,
      });
    },
    "Agent status read",
  );
  return out;
}

export async function prewarmRecentlyActiveSessions(
  deps: WatchdogDependencies,
): Promise<void> {
  const cap = deps.config.warm_pool_size ?? 0;
  if (cap <= 0) return;
  if (!governor.admit("warm_pool")) return;
  if (!hasTmux()) return;

  const now = Date.now();
  // Cheap prefilter (status + recency + has conversation) so the expensive aliveness
  // probe runs on a handful of sessions, not all of them.
  const prefiltered: Array<{
    sessionId: string;
    convId: string;
    status: string;
    tsMs: number;
  }> = [];
  for (const { sessionId, data } of await readAgentStatusFiles()) {
    if (!data?.ts) continue;
    const tsMs = data.ts * 1000;
    if (now - tsMs > WARM_POOL_RECENCY_WINDOW_MS) continue;
    if (!WARM_POOL_ACTIVE_STATUSES.has(data.status)) continue;
    // A session that died mid-turn is its turn claim's to bring back with a
    // continue; an empty warm resume would land it idle and lose the turn.
    if (turnClaims().get(sessionId)) continue;
    const convId = deps.conversationCache[sessionId];
    if (!convId) continue;
    prefiltered.push({ sessionId, convId, status: data.status, tsMs });
  }
  if (prefiltered.length === 0) return;

  const candidates: WarmCandidate[] = [];
  for (const p of prefiltered) {
    let agentAlive = false;
    try {
      const live = await resolveLiveTmuxTarget(p.convId, p.sessionId, "claude");
      agentAlive = !!live.tmuxTarget;
    } catch {}
    candidates.push({
      sessionId: p.sessionId,
      status: p.status,
      tsMs: p.tsMs,
      agentAlive,
      fatal: resumeFatalReasons.has(p.sessionId),
    });
  }

  const toWarm = selectSessionsToWarm(candidates, now, {
    recencyWindowMs: WARM_POOL_RECENCY_WINDOW_MS,
    cap,
  });
  const aliveCount = candidates.filter((c) => c.agentAlive).length;
  log(
    `Warm pool: evaluated ${candidates.length} recent active session(s) — ${aliveCount} already warm, ${candidates.length - aliveCount} dead, warming ${toWarm.length} (cap=${cap})`,
  );
  if (toWarm.length === 0) return;
  log(
    `Warm pool: re-warming session(s) with dead agents: ${toWarm.map((s) => s.slice(0, 8)).join(", ")}`,
  );
  for (const sessionId of toWarm) {
    const convId = deps.conversationCache[sessionId];
    try {
      // Empty content = resume-only: spin up the agent, inject nothing.
      const ok = await autoResumeSession(
        sessionId,
        deps.titleCache,
        undefined,
        convId,
      );
      log(
        `Warm pool: ${ok ? "re-warmed" : "failed to re-warm"} session ${sessionId.slice(0, 8)}`,
      );
    } catch (err) {
      log(
        `Warm pool: error re-warming ${sessionId.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
