import {
  type HookStatusData,
  lastHookStatus,
} from "./transcript-pass-state.js";
import { resumeInFlight } from "./resume-state.js";
import { pendingMessageOutcome } from "./pending-message-outcome.js";
import {
  authorizesTeardown,
  verdictFromProbe,
} from "@codecast/sessions/liveness";
import { sendAgentStatus } from "./agent-status-send.js";
import { AGENT_STATUS_DIR } from "./hook-status-ingress.js";
import { findReapTranscript } from "./orphan-reap-policy.js";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { timeSyncFs } from "./slowSync.js";
import { governor, describeLoad } from "./loadGovernor.js";
import {
  REVIVE_CANDIDATE_STATUSES,
  REVIVE_MAX_PER_PASS,
  recentRevives,
  isStationHandOpening,
  stationHandsFirst,
  REVIVE_MESSAGE,
  lastSignOfLifeMs,
  midWorkReviveDecision,
  priorRevives,
  recordRevive,
  unrecordRevive,
  reviveClientId,
} from "./midWorkRevive.js";
import {
  TurnClaimLedger,
  TurnClaimRecovery,
  awaitingResume,
  type ClaimFacts,
  type TurnClaim,
} from "./turnClaims.js";
import { walkFiles } from "./fsWalk.js";
import { isCursorTranscriptPath } from "./cursorTranscriptWatcher.js";
import { getPosition } from "./positionTracker.js";
import { SyncService } from "./syncService.js";
import { daemonWorkersEnabled } from "./workers/bridge.js";
import { collectScan } from "./workers/scanClient.js";
import { yieldScanBatch } from "./scanBatch.js";
import { isSafeStatusSessionId } from "./statusSpool.js";
import type { LivenessVerdict } from "@codecast/sessions/liveness";
import { defaultConfigDir } from "./config/configDir.js";
import { jsonlTailApiError } from "./pane-transcript-probes.js";
import { log, logConvexFailure } from "./daemon-log.js";
import {
  readFileTailSync,
  transcriptTailEndsInterrupted,
  classifyTranscriptTail,
} from "./transcript-turn-status.js";
import { openBackgroundTasks } from "./open-task-verification.js";
import { watchdogHost } from "./watchdog-host.js";

const CONFIG_DIR = defaultConfigDir();

interface StaleCursorSession {
  sessionId: string;
  workspacePath: string;
  dbPath: string;
  mtimeMs: number;
}

// The last sweep's row count per db, keyed on the newest of the db and its
// wal mtime: a write lands in the wal first and the db's own mtime only moves
// on checkpoint (the same rule cursorWatcher uses). The sqlite open is the
// one sync step here, so it runs only for a db that changed since last time;
// the position compare still runs every sweep, so a failed sync is retried.
const cursorStaleSweepSeen = new Map<
  string,
  { mtimeMs: number; maxRowId: number; workspacePath?: string | null }
>();

export async function findStaleCursorSessions(
  maxAgeMs: number = 7 * 24 * 60 * 60 * 1000,
): Promise<StaleCursorSession[]> {
  const workspaceStoragePath = watchdogHost().getCursorWorkspaceStoragePath();
  if (!workspaceStoragePath) return [];
  const now = Date.now();
  const newestByDb = new Map<string, number>();
  await walkFiles(
    workspaceStoragePath,
    {
      policy: { files: "cursorDb" },
      maxDepth: 2,
      fileFilter: (rel) => /state\.vscdb(-wal)?$/.test(rel),
    },
    (f) => {
      const dbPath = f.path.endsWith("-wal")
        ? f.path.slice(0, -"-wal".length)
        : f.path;
      newestByDb.set(
        dbPath,
        Math.max(newestByDb.get(dbPath) ?? 0, f.stat.mtimeMs),
      );
    },
  );

  if (daemonWorkersEnabled()) {
    const changed = [...newestByDb]
      .filter(
        ([file, mtimeMs]) =>
          now - mtimeMs <= maxAgeMs &&
          cursorStaleSweepSeen.get(file)?.mtimeMs !== mtimeMs,
      )
      .map(([file]) => file);
    for (let i = 0; i < changed.length; i += 128) {
      const paths = changed.slice(i, i + 128);
      const rows = await collectScan({ name: "cursorDatabases", paths });
      for (const row of rows) {
        if (row.type === "cursorError") continue;
        if (row.type !== "cursorDb")
          throw new Error("invalid cursor observation");
        cursorStaleSweepSeen.set(row.path, {
          mtimeMs: newestByDb.get(row.path)!,
          maxRowId: row.maxRowId ?? 0,
          workspacePath: row.workspacePath,
        });
      }
      await yieldScanBatch();
    }
  }
  const staleSessions: StaleCursorSession[] = [];
  let applied = 0;
  for (const [dbPath, mtimeMs] of newestByDb) {
    if (++applied % 128 === 0) await yieldScanBatch();
    if (now - mtimeMs > maxAgeMs) continue;
    try {
      let seen = cursorStaleSweepSeen.get(dbPath);
      if (!seen || seen.mtimeMs !== mtimeMs) {
        if (daemonWorkersEnabled()) continue;
        seen = {
          mtimeMs,
          maxRowId: timeSyncFs("getCursorMaxRowId", dbPath, () =>
            watchdogHost().getCursorMaxRowId(dbPath),
          ),
        };
        cursorStaleSweepSeen.set(dbPath, seen);
      }
      if (seen.maxRowId <= 0) continue;
      if (seen.maxRowId <= getPosition(dbPath)) continue;

      const workspaceStorageDir = path.dirname(dbPath);
      const workspaceHash = path.basename(workspaceStorageDir);
      staleSessions.push({
        sessionId: workspaceHash,
        workspacePath:
          (seen.workspacePath === undefined
            ? watchdogHost().getCursorWorkspaceFolderPath(workspaceStorageDir)
            : seen.workspacePath) || workspaceHash,
        dbPath,
        mtimeMs,
      });
    } catch {
      continue;
    }
  }

  staleSessions.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return staleSessions;
}

export function findStaleCursorTranscriptFiles(
  maxAgeMs: number = 7 * 24 * 60 * 60 * 1000,
): Promise<string[]> {
  return watchdogHost().findStaleFiles(
    path.join(process.env.HOME || "", ".cursor", "projects"),
    { policy: { files: "cursorStale" }, fileFilter: isCursorTranscriptPath },
    maxAgeMs,
    (f) => f.stat.size !== getPosition(f.path),
  );
}

// What the stale-status watchdog knows about a session whose status file has
// gone quiet. The watchdog's job is to catch sessions that ended without a
// SessionEnd hook, using idle time as a proxy for "the agent died". But a live
// agent simply waiting for the user's next prompt is indistinguishable from a
// dead one by time alone — so a found process is `live` and ends it there.
// Marking a live, idle-waiting session completed flips its conversation to
// "stopped" in the UI and stops the web from streaming the next turn until a
// manual reload (root cause of "tmux messages didn't sync to the web UI" after
// an idle gap).
//
// With no process found, the age is the evidence: below the threshold nothing
// has been established either way (`unverifiable`), past it this device's own
// process table is the positive absence that `exited` requires. A status
// written before this machine booted needs no age: the boot ended its
// process. Waiting out the threshold after a restart held every hand that
// died with the machine for 30 minutes before the watchdog even looked
// (ct-59998's Implement hand, 2026-10-16).
//
// `hasLiveAgentProcess` must come from a probe that COMPLETED — a probe that
// threw answers nothing, and feeding its failure in here as `false` would let a
// broken `ps` read reap a live session. Callers hold a probe rather than a
// boolean: use `staleSessionVerdictFromProbe` below, which is the only route the
// watchdog takes.
// How long a session must be silent before a process lookup that finds nothing is believed.
const WATCHDOG_ACTIVE_STALE_MS = 30 * 60 * 1000;

const WATCHDOG_IDLE_STALE_MS = 10 * 60 * 1000;

// The watchdog's time rule for a pane: a process lookup that finds nothing is
// believed only once the status is older than its staleness bound, or was
// written before this boot. A lookup can miss a live agent; time cannot.
export function paneStaleEnough(
  status: string | undefined,
  ageMs: number,
  predatesBoot: boolean,
  bounds: { idleStaleMs?: number; activeStaleMs?: number } = {},
): boolean {
  if (predatesBoot) return true;
  const idle = status === "idle" || status === "stopped";
  return (
    ageMs >=
    (idle
      ? (bounds.idleStaleMs ?? WATCHDOG_IDLE_STALE_MS)
      : (bounds.activeStaleMs ?? WATCHDOG_ACTIVE_STALE_MS))
  );
}

export function staleSessionLivenessVerdict(args: {
  status: string | undefined;
  ageMs: number;
  hasLiveAgentProcess: boolean;
  idleStaleMs?: number;
  activeStaleMs?: number;
  /** The status was written before this machine last booted. */
  predatesBoot?: boolean;
}): LivenessVerdict {
  if (args.hasLiveAgentProcess) return "live";
  return paneStaleEnough(args.status, args.ageMs, !!args.predatesBoot, args)
    ? "exited"
    : "unverifiable";
}

// The watchdog's teardown gate, kept as its own name because that is what the
// caller and its regression suite ask.
export function shouldMarkSessionCompleted(args: {
  status: string | undefined;
  ageMs: number;
  hasLiveAgentProcess: boolean;
  idleStaleMs?: number;
  activeStaleMs?: number;
  predatesBoot?: boolean;
}): boolean {
  return authorizesTeardown(staleSessionLivenessVerdict(args));
}

// The same verdict, taken from a probe that may FAIL rather than from a boolean.
//
// This is the seam the boolean cannot express: `hasLiveAgentProcess: false` says
// "the process table answered, and nothing is there", and a probe that threw says
// nothing at all. Collapsing the two hands a broken `ps` read the same authority
// as a completed search, which is how a live session gets stamped completed —
// the failure the whole verdict vocabulary exists to prevent. So the throw
// becomes `unverifiable` here, the sweep leaves that session alone, and the next
// tick five minutes later asks again (ct-49557).
export function staleSessionVerdictFromProbe(
  args: {
    status: string | undefined;
    ageMs: number;
    idleStaleMs?: number;
    activeStaleMs?: number;
    predatesBoot?: boolean;
  },
  probeAgentProcess: () => Promise<unknown>,
): Promise<LivenessVerdict> {
  return verdictFromProbe(async () =>
    staleSessionLivenessVerdict({
      ...args,
      hasLiveAgentProcess: !!(await probeAgentProcess()),
    }),
  );
}

// When this machine last booted. A status file older than this outlived its process.
export const MACHINE_BOOTED_AT = Date.now() - os.uptime() * 1000;

const REVIVE_LEDGER_FILE =
  process.env.NODE_ENV === "test"
    ? path.join(process.env.TMPDIR || "/tmp", "codecast-test-revives.json")
    : path.join(CONFIG_DIR, "revives.json");

// The status files in the order a pass works them: station hands of workflow
// runs first among those it may revive (midWorkRevive.stationHandsFirst), so
// the per-pass cap never holds a run's hand behind interactive sessions.
export async function stationHandsFirstForRevive<
  T extends { sessionId: string; data: HookStatusData | null },
>(files: T[], now: number): Promise<T[]> {
  const stations = await stationHandSessions(
    files
      .filter((f) => REVIVE_CANDIDATE_STATUSES.has(f.data?.status ?? ""))
      .map((f) => f.sessionId),
    now,
  );
  return stationHandsFirst(files, (f) => stations.has(f.sessionId));
}

// Which of these sessions are the hands of a workflow run's station, read from each transcript's opening.
async function stationHandSessions(
  sessionIds: string[],
  now: number,
): Promise<Set<string>> {
  const stations = new Set<string>();
  await watchdogHost().runBounded(sessionIds, 8, async (sessionId) => {
    const transcript = findReapTranscript(sessionId, now);
    if (!transcript) return;
    const handle = await fs.promises.open(transcript.path, "r");
    try {
      const head = Buffer.alloc(65_536);
      const { bytesRead } = await handle.read(head, 0, head.length, 0);
      if (isStationHandOpening(head.subarray(0, bytesRead).toString("utf-8")))
        stations.add(sessionId);
    } finally {
      await handle.close();
    }
  });
  return stations;
}

// Turn claims (turnClaims.ts, docs/architecture/turn-claims.md): which
// sessions on this machine are mid-turn. The ledger survives a daemon restart
// and a reboot; the recovery pass continues each claimed session whose agent
// process is gone, once per attempt, and stops at the cap with a visible reason.
const TURN_CLAIMS_FILE =
  process.env.NODE_ENV === "test"
    ? path.join(
        process.env.TMPDIR || "/tmp",
        `codecast-test-turn-claims-${process.pid}.json`,
      )
    : path.join(CONFIG_DIR, "turn-claims.json");

let turnClaimLedger: TurnClaimLedger | null = null;

export function turnClaims(): TurnClaimLedger {
  return (turnClaimLedger ??= new TurnClaimLedger(
    TURN_CLAIMS_FILE,
    Date.now,
    (continueId) => {
      // A claim that ended, or an attempt superseded: its continue must not arrive later as a stray restart notice.
      watchdogHost()
        .syncServiceRef()
        ?.cancelPendingMessage(continueId)
        .catch(() => {});
    },
  ));
}

// Sessions whose pane this daemon saw disappear (handleDeadSession): an
// observed exit, so the pane time rule does not apply. Cleared by the
// session's next status.
export const observedDeadPanes = new Set<string>();

export function requestTurnClaimRecovery(): Promise<void> {
  if (
    !watchdogHost().turnClaimBootDone() ||
    watchdogHost().isInWakeGrace() ||
    watchdogHost().isSyncPaused() ||
    watchdogHost().readDaemonState()?.authExpired
  )
    return Promise.resolve();
  return watchdogHost().turnClaimRecovery()?.request() ?? Promise.resolve();
}

function forgetStatusFile(sessionId: string): void {
  if (isSafeStatusSessionId(sessionId))
    void fs.promises
      .unlink(path.join(AGENT_STATUS_DIR, `${sessionId}.json`))
      .catch(() => {});
}

export function makeTurnClaimRecovery(
  syncService: SyncService,
): TurnClaimRecovery {
  return new TurnClaimRecovery({
    ledger: turnClaims(),
    now: () => Date.now(),
    log: (line) => log(line),
    admit: (claim) =>
      admitRevive(
        claim.sessionId,
        `[turn-claims] resume of ${claim.sessionId.slice(0, 8)}`,
      ),
    order: async (claims) => {
      const stations = await stationHandSessions(
        claims.map((c) => c.sessionId),
        Date.now(),
      );
      return stationHandsFirst(claims, (c) => stations.has(c.sessionId));
    },
    inspect: async (claim) => {
      const { sessionId, conversationId, claimedAt } = claim;
      const now = Date.now();
      const sdk = !!watchdogHost().claudeSdkBackend()?.owns(conversationId);
      const statusAt = Math.max(
        claimedAt,
        (lastHookStatus.get(sessionId)?.ts ?? 0) * 1000,
      );
      const recentResumes = recentRevives(
        priorRevives(REVIVE_LEDGER_FILE, conversationId),
        now,
      );
      // Is the claim's continue still queued, or did a person cancel it? Asked
      // up front while the resume has not reported back (it decides whether the
      // attempt is still in flight), and otherwise only once the process is gone.
      // Stalled (failed, undeliverable): delivery gave up on a session that
      // never came up, so the attempt is spent like one that landed.
      const askContinue = (): Promise<ClaimFacts["continueState"]> =>
        claim.continueId && !claim.continuedAt
          ? pendingMessageOutcome(syncService, claim.continueId).catch(
              () => "unknown" as const,
            )
          : Promise.resolve("unknown");
      let continueState = awaitingResume(claim)
        ? await askContinue()
        : "unknown";
      const unknown = {
        ownedElsewhere: false,
        lifecycle: undefined,
        interruptedByUser: false,
        limitParked: false,
        lastLifeAt: statusAt,
        recentRevives: recentResumes,
        continueState,
      };
      // Delivery is bringing the session back right now (a person's message, a
      // restart): whatever it starts reports its own statuses.
      if (
        resumeInFlight.has(sessionId) ||
        watchdogHost().restartingSessionIds().has(sessionId)
      )
        return { ...unknown, liveness: "unverifiable" as const };
      // Inside the pane's time rule the answer cannot be "exited", so nothing is probed or looked up.
      if (
        !sdk &&
        !paneStaleEnough(
          "working",
          now - statusAt,
          statusAt < MACHINE_BOOTED_AT || observedDeadPanes.has(sessionId),
        )
      )
        return { ...unknown, liveness: "unverifiable" as const };
      // The process first: it answers most passes (a live pane mid-turn) with
      // no server lookup at all.
      const transcript = findReapTranscript(sessionId, now);
      const lastLifeAt = Math.max(
        statusAt,
        transcript ? await lastSignOfLifeMs(transcript.path) : 0,
      );
      // An SDK host's pid is definitive.
      const liveness = sdk
        ? await watchdogHost().claudeSdkBackend()!.hostVerdict(conversationId)
        : await staleSessionVerdictFromProbe(
            {
              status: "working",
              ageMs: now - lastLifeAt,
              predatesBoot:
                lastLifeAt < MACHINE_BOOTED_AT ||
                observedDeadPanes.has(sessionId),
            },
            () =>
              watchdogHost().findSessionProcess(
                sessionId,
                watchdogHost().detectSessionAgentType(sessionId),
              ),
          );
      if (!authorizesTeardown(liveness))
        return { ...unknown, liveness, lastLifeAt };
      if (!awaitingResume(claim)) continueState = await askContinue();
      const facts = await deadSessionFacts(
        syncService,
        sessionId,
        conversationId,
        now,
        { lastLifeAt },
      );
      const ownedElsewhere = await syncService
        .getConversationOwnerInfo(conversationId, { strict: true })
        .then(
          (info) => watchdogHost().ownedByAnotherDevice(info),
          () => null,
        );
      // The claim's own continue keeps the flag set while it is stalled, and
      // the flag cannot say whose message it is; then continueState judges.
      // Any other time a pending message is someone else's, and holds.
      return {
        ...facts,
        liveness,
        ownedElsewhere,
        lastLifeAt,
        recentRevives: recentResumes,
        continueState,
        messagePending:
          !!facts.lifecycle?.hasPendingMessages &&
          !(claim.continueId && continueState === "stalled"),
      };
    },
    // Numbered by claim and attempt: the server dedupes a client id within the minute.
    resume: (claim) =>
      queueRevive(
        syncService,
        claim.conversationId,
        Date.now(),
        `${Math.floor(claim.claimedAt / 1000)}a${claim.attempts}`,
      ),
    settle: (claim: TurnClaim, reason) => {
      // A moved session runs elsewhere, and an SDK host reported its own stop.
      if (
        reason === "moved" ||
        watchdogHost().claudeSdkBackend()?.owns(claim.conversationId)
      )
        return forgetStatusFile(claim.sessionId);
      markDeadSessionCompleted(
        syncService,
        claim.conversationId,
        claim.sessionId,
        `turn claim of ${claim.sessionId.slice(0, 8)} conv=${claim.conversationId.slice(0, 12)} released (${reason})`,
      );
    },
    // The ledger withdraws a continue still queued (turnClaims' withdraw), so it cannot resume the session behind this message.
    fail: (claim, message) => {
      forgetStatusFile(claim.sessionId);
      syncService
        .setSessionError(claim.conversationId, message)
        .catch(logConvexFailure);
      sendAgentStatus(
        syncService,
        claim.conversationId,
        claim.sessionId,
        "stopped",
      );
    },
  });
}

// What both revive paths read about a session whose process is gone: whether
// the person still holds it, and its transcript's say (an interrupt, a usage
// limit, its last sign of life).
async function deadSessionFacts(
  syncService: SyncService,
  sessionId: string,
  convId: string,
  now: number,
  known: { lastLifeAt?: number } = {},
) {
  // null: no such conversation. undefined: the lookup failed.
  const lifecycle = await syncService
    .getConversationLifecycle(convId, sessionId, { strict: true })
    .catch(() => undefined);
  const transcript = findReapTranscript(sessionId, now);
  let tail = "";
  try {
    if (transcript) tail = readFileTailSync(transcript.path);
  } catch {}
  const apiError = tail ? jsonlTailApiError(tail) : null;
  return {
    lifecycle,
    transcript,
    interruptedByUser: !!tail && transcriptTailEndsInterrupted(tail),
    limitParked: apiError === "limit",
    turnFailed: apiError !== null && apiError !== "limit",
    // The last turn ended normally (a Stop the ledger never saw: a dropped post, a fenced hook).
    turnFinished:
      !!tail &&
      classifyTranscriptTail(tail, { skipLocalCommands: true }) === "idle",
    lastLifeAt:
      known.lastLifeAt ??
      (transcript ? await lastSignOfLifeMs(transcript.path) : 0),
  };
}

// Both revive paths: the load governor's say on one more resume now.
function admitRevive(sessionId: string, what: string): boolean {
  if (governor.admit("revive", sessionId)) return true;
  log(`${what} held: machine ${describeLoad()}`);
  return false;
}

// Both revive paths: count the revive in the shared budget, then queue the
// revive message (delivery resumes the session). Counted first, so a daemon
// that dies in between still spent it. The budget is per conversation: a
// resume that lands on a new session id must not start it over. Its message
// id; null when this machine's recovery is off.
async function queueRevive(
  syncService: SyncService,
  convId: string,
  now: number,
  attempt?: string,
): Promise<string | null> {
  recordRevive(REVIVE_LEDGER_FILE, convId, now);
  let id: string | null;
  try {
    id = await syncService.enqueueUserMessage(
      convId,
      REVIVE_MESSAGE,
      reviveClientId(convId, now, attempt),
    );
  } catch (err) {
    // A call that failed queued nothing we know of; the next try counts again.
    unrecordRevive(REVIVE_LEDGER_FILE, convId, now);
    throw err;
  }
  if (!id) unrecordRevive(REVIVE_LEDGER_FILE, convId, now);
  return id;
}

// A session whose process is gone and that nothing will bring back: completed, stopped, its status file gone.
export function markDeadSessionCompleted(
  syncService: SyncService,
  convId: string,
  sessionId: string,
  why: string,
): void {
  log(`[COMPLETE] ${why}, marking completed`);
  syncService.markSessionCompleted(convId).catch(logConvexFailure);
  sendAgentStatus(syncService, convId, sessionId, "stopped");
  forgetStatusFile(sessionId);
}

// One revive attempt for a session the watchdog found dead mid-work: queue the
// revive message (delivery resumes the session), or say why not. "deferred"
// means try again next pass: this pass hit its cap, or the queue write failed.
export async function reviveMidWorkSession(
  syncService: SyncService,
  sessionId: string,
  convId: string,
  status: string | undefined,
  ageMs: number,
  now: number,
  revivesThisPass: number,
): Promise<"revived" | "deferred" | "declined"> {
  const facts = await deadSessionFacts(syncService, sessionId, convId, now);
  if (facts.transcript) ageMs = Math.min(ageMs, now - facts.lastLifeAt);
  const prior = priorRevives(REVIVE_LEDGER_FILE, convId);
  const decision = midWorkReviveDecision({
    status,
    ageMs,
    lifecycle: facts.lifecycle,
    interruptedByUser: facts.interruptedByUser,
    limitParked: facts.limitParked,
    turnFailed: facts.turnFailed,
    // The process is gone, so every task its transcript still holds open died with it.
    wakeDiedWithProcess:
      status === "dormant" &&
      !!facts.transcript &&
      openBackgroundTasks(facts.transcript.path, sessionId).length > 0,
    priorRevives: prior,
    now,
  });
  const tag = `${status} session ${sessionId.slice(0, 8)} (${Math.round(ageMs / 60000)}min, no live process)`;
  if (!decision.revive) {
    log(`Watchdog: not reviving ${tag}: ${decision.reason}`);
    return "declined";
  }
  if (revivesThisPass >= REVIVE_MAX_PER_PASS) {
    log(
      `Watchdog: revive of ${tag} deferred to the next pass (${REVIVE_MAX_PER_PASS} this pass)`,
    );
    return "deferred";
  }
  if (!admitRevive(sessionId, `Watchdog: revive of ${tag}`)) return "deferred";
  try {
    if (!(await queueRevive(syncService, convId, now))) {
      log(`Watchdog: not reviving ${tag}: recovery is off on this machine`);
      return "declined";
    }
  } catch (err) {
    log(
      `Watchdog: revive of ${tag} failed to queue (${err instanceof Error ? err.message : String(err)}); retrying next pass`,
    );
    return "deferred";
  }
  log(
    `Watchdog: ${tag} died mid-work; revived (${prior.length + 1} in the budget window)`,
  );
  return "revived";
}
