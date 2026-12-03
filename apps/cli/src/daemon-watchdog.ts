import {
  startedSessionTmux,
  STARTED_SESSION_TTL_MS,
} from "./transcript-pass-state.js";
import {
  codexRolloutCwd,
  processCodexSession,
} from "./codex-transcript-pass.js";
import { WorkerUnavailable } from "./workers/worker-errors.js";
import {
  authorizesTeardown,
  confineToOwningDevice,
} from "@codecast/sessions/liveness";
import { currentAgentStatus } from "./hook-status-ingress.js";
import * as fs from "fs";
import * as path from "path";
import { REVIVE_CANDIDATE_STATUSES } from "./midWorkRevive.js";
import { claimTransition } from "./turnClaims.js";
import { EXIT_DO_NOT_RESTART } from "./supervision.js";
import { writeDaemonExitStamp } from "./daemonMarkers.js";
import { transcriptScopeRefusal } from "./syncScope.js";
import { listCodecastPanesAsync } from "./tmux.js";
import { HERD_SESSION, herdrSocketPath } from "./herdr.js";
import { herdViewerAlive } from "./herdViewer.js";
import {
  HerdTitles,
  herdMembers,
  serverTitles,
  syncHerdStatus,
} from "./herdMirror.js";
import { defaultConfigDir } from "./config/configDir.js";
import { type TitleCache } from "./titleCache.js";
import { log, logError, LOG_FILE } from "./daemon-log.js";
import { watchdogHost } from "./watchdog-host.js";
import {
  type WatchdogDependencies,
  readAgentStatusFiles,
  prewarmRecentlyActiveSessions,
} from "./watchdog-reconciliation.js";
import {
  stationHandsFirstForRevive,
  MACHINE_BOOTED_AT,
  paneStaleEnough,
  turnClaims,
  staleSessionVerdictFromProbe,
  reviveMidWorkSession,
  markDeadSessionCompleted,
  requestTurnClaimRecovery,
  findStaleCursorSessions,
  findStaleCursorTranscriptFiles,
} from "./stale-session-revive.js";
import { bootPacingNow } from "./loop-freeze-probe.js";

const CONFIG_DIR = defaultConfigDir();

export function startWatchdog(deps: WatchdogDependencies): NodeJS.Timeout {
  log("Watchdog started");
  // Sweep at boot (the previous daemon's orphans) and on every tick.
  watchdogHost()
    .reapOrphanedTmuxClients()
    .catch(() => {});
  let watchdogRunning = false;
  let watchdogStartedAt = 0;
  const WATCHDOG_TIMEOUT_MS = 4 * 60 * 1000; // 4 minutes - must complete before next 5-min interval

  return setInterval(async () => {
    if (watchdogHost().isInWakeGrace()) return;
    if (watchdogRunning) {
      const elapsed = Date.now() - watchdogStartedAt;
      if (elapsed > WATCHDOG_TIMEOUT_MS) {
        log(
          `[WARN] Watchdog stalled for ${Math.round(elapsed / 1000)}s, force-resetting`,
        );
        watchdogRunning = false;
      } else {
        return;
      }
    }
    watchdogRunning = true;
    watchdogStartedAt = Date.now();
    try {
      const state = watchdogHost().readDaemonState();
      const now = Date.now();

      watchdogHost().saveDaemonState({ lastWatchdogCheck: now });

      if (state?.authExpired) {
        return;
      }

      if (watchdogHost().isSyncPaused()) {
        return;
      }

      // Validate process cache
      watchdogHost()
        .validateProcessCache()
        .catch(() => {});
      watchdogHost()
        .reapOrphanedTmuxClients()
        .catch(() => {});

      // Prune the daemon's internal tracking of started sessions older than
      // STARTED_SESSION_TTL_MS. Two cases:
      //   - tmux has-session fails → the session is genuinely gone, just untrack.
      //   - tmux still exists → stop tracking it but leave the pane alone. The
      //     user may still be using it; "agent process not visible" is the weak
      //     signal we no longer trust as grounds for tearing down a pane.
      for (const [convId, entry] of startedSessionTmux.entries()) {
        if (now - entry.startedAt > STARTED_SESSION_TTL_MS) {
          try {
            await watchdogHost().tmuxExec(
              ["has-session", "-t", entry.tmuxSession],
              {
                timeout: 3000,
                killSignal: "SIGKILL",
              },
            );
            log(
              `Untracking started session ${entry.tmuxSession} after ${Math.round((now - entry.startedAt) / 3600000)}h (leaving tmux in place)`,
            );
            watchdogHost().deleteStartedSession(convId);
          } catch {
            watchdogHost().deleteStartedSession(convId);
          }
        }
      }

      // Zombie reaping of untracked cc-resume-*/cc-claude-* tmux sessions has been
      // removed. It used the same weak isTmuxAgentAlive signal that we no longer
      // act on. Orphan accumulation is a manual cleanup — `tmux kill-session` from
      // a shell, or the UI's Kill & restart on a specific conversation.

      // Mark stale agent-status files as completed (session ended without SessionEnd hook)
      try {
        let revivesThisPass = 0;
        for (const {
          sessionId,
          filePath,
          data,
        } of await stationHandsFirstForRevive(
          await readAgentStatusFiles(),
          now,
        )) {
          try {
            if (!data?.ts) continue;
            const ageMs = now - data.ts * 1000;
            // Cheap time gate first, so we only pay for a process lookup on
            // sessions that are actually stale by time.
            const predatesBoot = data.ts * 1000 < MACHINE_BOOTED_AT;
            if (!paneStaleEnough(data.status, ageMs, predatesBoot)) continue;
            const convId = deps.conversationCache[sessionId];
            if (!convId) {
              await fs.promises.unlink(filePath).catch(() => {});
              continue;
            }
            // A turn that was still open is the turn claim's to settle or resume
            // (turnClaims.ts). A status from before the ledger existed opens it.
            // A claim released since (a kill, a restart) refuses it: then the
            // file is stale, and the sweep below settles it as before.
            // A claimed session is the pass's whatever its file says (a death during an automatic compaction).
            if (turnClaims().get(sessionId)) continue;
            if (
              claimTransition(data.status ?? "") === "open" &&
              turnClaims().open(sessionId, convId, data.ts * 1000)
            )
              continue;
            // An SDK session's Claude has no tty for the process lookup below to find, and its host
            // says itself when it is gone: idle there is a person not typing, not an exit. Matched by
            // conversation, so a session id left behind by a /clear is skipped too.
            if (watchdogHost().claudeSdkBackend()?.owns(convId)) continue;
            // Stale by time — but is the agent actually gone, or just idling for
            // the user? Only reap when the process table ANSWERED and nothing was
            // there; a probe that threw is carried as `unverifiable` (see predicate).
            const verdict = await staleSessionVerdictFromProbe(
              { status: data.status, ageMs, predatesBoot },
              () =>
                watchdogHost()
                  .findSessionProcess(
                    sessionId,
                    watchdogHost().detectSessionAgentType(sessionId),
                  )
                  .catch((err) => {
                    // Logged where the failure is still legible, then rethrown so the
                    // verdict carries it as `unverifiable` rather than as an absence.
                    log(
                      `Watchdog: could not check ${sessionId.slice(0, 8)} for a live agent (${err instanceof Error ? err.message : String(err)}) — leaving it alone until the next sweep`,
                    );
                    throw err;
                  }),
            );
            if (!authorizesTeardown(verdict)) continue;
            // Why: a session MOVED to another machine leaves its status file here,
            // and this device's process table says nothing about an agent running
            // over there — only the owning device may report an exit. An owner
            // lookup that fails is not permission either; the next sweep retries
            // (ct-49557).
            const ownership = await deps.syncService
              .getConversationOwnerInfo(convId)
              .then((info) => !watchdogHost().ownedByAnotherDevice(info))
              .catch(() => false);
            if (!authorizesTeardown(confineToOwningDevice(verdict, ownership)))
              continue;
            // A process that died mid-work is brought back rather than closed
            // (midWorkRevive.ts). Deferred revives keep the status file, so the
            // next pass finds them again.
            if (REVIVE_CANDIDATE_STATUSES.has(data.status ?? "")) {
              const outcome = await reviveMidWorkSession(
                deps.syncService,
                sessionId,
                convId,
                data.status,
                ageMs,
                now,
                revivesThisPass,
              );
              if (outcome === "revived") revivesThisPass++;
              if (outcome !== "declined") {
                if (outcome === "revived")
                  await fs.promises.unlink(filePath).catch(() => {});
                continue;
              }
            }
            markDeadSessionCompleted(
              deps.syncService,
              convId,
              sessionId,
              `Watchdog: stale ${data.status} session ${sessionId.slice(0, 8)} conv=${convId.slice(0, 12)} (${Math.round(ageMs / 60000)}min, no live process)`,
            );
          } catch (err) {
            log(
              `Watchdog: status sweep failed for ${path.basename(filePath)}: ${err instanceof Error ? err.message : String(err)}`,
              "warn",
            );
          }
        }
      } catch (err) {
        log(
          `Watchdog: status sweep failed: ${err instanceof Error ? err.message : String(err)}`,
          "warn",
        );
      }
      void requestTurnClaimRecovery();

      // Tier 3 warm pool (opt-in): after stale files are reaped above, re-warm the most
      // recently-active sessions whose agent has died so a follow-up skips the cold boot.
      try {
        await prewarmRecentlyActiveSessions(deps);
      } catch (err) {
        log(
          `Warm pool tick error: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      // Check for watcher staleness -- only restart if idle for 60+ min.
      // Short idle periods are normal (no active sessions, nighttime, etc.)
      const watcherIdleMinutes = Math.floor(
        (now - watchdogHost().lastWatcherEventTime()) / 60000,
      );
      if (watcherIdleMinutes >= 60) {
        log(`Watcher idle for ${watcherIdleMinutes}min, restarting`);
        // Guard with a timeout. The synchronous form of this call previously
        // deadlocked the event loop indefinitely against bun's File Watcher
        // thread on an os_unfair_lock (see recursiveWatcher.restart()).
        // Promise.race lets the watchdog tick recover even if the deadlock recurs.
        try {
          await Promise.race([
            deps.watcher.restart(),
            new Promise((_, reject) =>
              setTimeout(
                () => reject(new Error("watcher restart timeout after 10s")),
                10_000,
              ),
            ),
          ]);
          watchdogHost().setLastWatcherEventTime(now);
          log(`Watcher restarted successfully`);
        } catch (err) {
          logError(
            "Failed to restart watcher",
            err instanceof Error ? err : new Error(String(err)),
          );
        }
      }

      const WATCHDOG_CONCURRENCY = bootPacingNow().watchdogSyncConcurrency;
      const WATCHDOG_MAX_STALE_PER_TYPE = 200;

      const find = async <T>(finder: () => Promise<T[]>): Promise<T[]> => {
        try {
          return (await finder()).slice(0, WATCHDOG_MAX_STALE_PER_TYPE);
        } catch (error) {
          if (!(error instanceof WorkerUnavailable)) throw error;
          return [];
        }
      };
      const staleClaudeFiles = await find(watchdogHost().findStaleSessionFiles);
      const staleCodexFiles = await find(
        watchdogHost().findStaleCodexSessionFiles,
      );
      const staleCursorSessions = await find(findStaleCursorSessions);
      const staleCursorTranscriptFiles = await find(
        findStaleCursorTranscriptFiles,
      );
      const totalStale =
        staleClaudeFiles.length +
        staleCodexFiles.length +
        staleCursorSessions.length +
        staleCursorTranscriptFiles.length;

      if (totalStale === 0) {
        return;
      }

      log(
        `Watchdog: Detected ${totalStale} files needing sync (concurrent=${WATCHDOG_CONCURRENCY}, cap=${WATCHDOG_MAX_STALE_PER_TYPE})`,
      );

      const currentRestarts = state?.watchdogRestarts || 0;
      watchdogHost().saveDaemonState({ watchdogRestarts: currentRestarts + 1 });

      await watchdogHost().runBounded(
        staleClaudeFiles,
        WATCHDOG_CONCURRENCY,
        async (filePath) => {
          const parts = filePath.split(path.sep);
          const sessionId = watchdogHost().resolveSessionId(filePath);
          const subagentsIndex = parts.lastIndexOf("subagents");
          const projectDirName =
            parts[subagentsIndex >= 2 ? subagentsIndex - 2 : parts.length - 2];
          const parentConversationId =
            subagentsIndex >= 1
              ? deps.conversationCache[parts[subagentsIndex - 1]]
              : undefined;
          const projectPath = watchdogHost().resolveTranscriptProjectPath(
            filePath,
            projectDirName,
          );
          if (
            transcriptScopeRefusal(
              projectPath,
              deps.config,
              watchdogHost().launchedTranscript(sessionId, filePath),
            )
          )
            return;

          log(`Watchdog: Syncing stale session ${sessionId}`);
          await deps.handoff.syncClaudeTranscript(
            filePath,
            sessionId,
            projectPath,
            parentConversationId,
          );
        },
        "Watchdog worker",
      );

      await watchdogHost().runBounded(
        staleCodexFiles,
        WATCHDOG_CONCURRENCY,
        async (filePath) => {
          const filename = path.basename(filePath, ".jsonl");
          const match = filename.match(
            /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i,
          );
          const sessionId = match ? match[1] : filename;
          // An out-of-scope rollout never gets a position, so it is stale on every tick.
          if (
            transcriptScopeRefusal(
              (await codexRolloutCwd(filePath)) ?? null,
              deps.config,
            )
          )
            return;

          log(`Watchdog: Syncing stale Codex session ${sessionId}`);

          await processCodexSession(
            filePath,
            sessionId,
            deps.syncService,
            deps.config.user_id!,
            deps.config.team_id,
            deps.conversationCache,
            deps.retryQueue,
            deps.pendingMessages,
            deps.titleCache,
            deps.updateState,
          );
        },
        "Watchdog worker",
      );

      await watchdogHost().runBounded(
        staleCursorSessions,
        WATCHDOG_CONCURRENCY,
        async (cursorSession) => {
          if (
            transcriptScopeRefusal(
              cursorSession.workspacePath,
              deps.config,
              watchdogHost().launchedTranscript(cursorSession.sessionId),
            )
          )
            return;

          log(
            `Watchdog: Syncing stale Cursor session ${cursorSession.sessionId}`,
          );
          await deps.handoff.syncCursorDatabase(
            cursorSession.dbPath,
            cursorSession.sessionId,
            cursorSession.workspacePath,
          );
        },
        "Watchdog worker",
      );

      await watchdogHost().runBounded(
        staleCursorTranscriptFiles,
        WATCHDOG_CONCURRENCY,
        (filePath) => deps.syncStaleCursorTranscript(filePath),
        "Watchdog worker",
      );

      log(`Watchdog: Sync completed for ${totalStale} files`);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error && err.stack ? `\n${err.stack}` : "";
      log(`Watchdog cycle aborted: ${errMsg}${stack}`);
    } finally {
      watchdogRunning = false;
    }
  }, watchdogHost().WATCHDOG_INTERVAL_MS());
}

// Stop for a configuration fact no restart can change, and say so in a way a
// supervisor can read: the stamp is what makes both watchdog forms stop reviving
// this daemon every minute into the same failure (supervision.ts). Everything
// here must survive a broken ~/.codecast, so nothing depends on the log file.
export function exitDoNotRestart(reason: string): never {
  console.error(
    `${reason}\nThe daemon will not be restarted until this is fixed. Then run: cast start`,
  );
  writeDaemonExitStamp(reason, CONFIG_DIR);
  try {
    fs.appendFileSync(
      LOG_FILE,
      `[${new Date().toISOString()}] [FATAL-CONFIG] ${reason}\n`,
    );
  } catch {}
  process.exit(EXIT_DO_NOT_RESTART);
}

export const HERD_TICK_MS = 3_000;

let herdTickRunning = false;

let herdTitles: HerdTitles | null = null;

/** One mirror pass into the `cast herd` session. Costs one stat when no herd
 *  is open, and one socket read plus one tmux list when one is. */
export async function tickHerd(titleCache: TitleCache): Promise<void> {
  if (herdTickRunning) return;
  const socketPath = herdrSocketPath(HERD_SESSION);
  if (
    !(await fs.promises.access(socketPath).then(
      () => true,
      () => false,
    ))
  )
    return;
  herdTickRunning = true;
  try {
    if (!(await herdViewerAlive(socketPath))) {
      await syncHerdStatus(socketPath, []);
      return;
    }
    const panes = await listCodecastPanesAsync();
    herdTitles ??= serverTitles(watchdogHost().readConfig());
    await herdTitles.refresh(panes.flatMap((p) => p.sessionId ?? []));
    const members = herdMembers(panes, {
      status: currentAgentStatus,
      title: (sessionId) => herdTitles?.get(sessionId) ?? titleCache[sessionId],
    });
    await syncHerdStatus(socketPath, members, (m) => log(`[HERD] ${m}`));
  } catch {
    // A socket file left by a stopped server: nothing to mirror into.
  } finally {
    herdTickRunning = false;
  }
}
