import { resumeSessionCache, lastResumeAt } from "./resume-state.js";
import { subagentActiveAgoMs } from "./subagent-links.js";
import { isClosedSession } from "@codecast/inbox/closedSession";
import { selfExecInfo } from "./selfExec.js";
import { hasOpenBackgroundWork } from "./agent-status-send.js";
import { ASK_INPUT_DIR, knownAgentStatus } from "./hook-status-ingress.js";
import * as fs from "fs";
import * as path from "path";
import { execFileAsync as _execFileAsync } from "./proc.js";
import { poolFile } from "./sim/pool.js";
import type { HibernationBoundary } from "./hibernation-io.js";
import {
  releaseSessionMadeWorktrees,
  releaseSessionWorktree,
  runTreesInUseVia,
} from "./worktreeGc.js";
import { scrubAgentEnv } from "./agentEnv.js";
import { isSafeStatusSessionId } from "./statusSpool.js";
import { classifyLivePaneFor } from "./tmuxPaneState.js";
import { log } from "./daemon-log.js";
import {
  readFileTailAsync,
  classifyTranscriptTailFor,
  transcriptTailLastRealTimestamp,
  transcriptTailLastRealRole,
} from "./transcript-turn-status.js";
import { reaperHost } from "./reaper-host.js";
import {
  findReapTranscript,
  REAP_IDLE_MS,
  danglingUserTurnIsReapable,
  askUserQuestionStillPending,
  reaperLog,
  type ReapCandidate,
  REAP_LIST_FORMAT,
  parseReapCandidateRow,
  paneAgentExited,
  DEAD_PANE_MAX_PER_PASS,
  resolveReapSessionId,
  type ReapPaneFacts,
  deadPaneReapBlock,
  paneChildCount,
  REAP_MAX_PER_PASS,
  reapPaneEligibility,
  summarizeReapSkips,
} from "./orphan-reap-policy.js";
import {
  parkHibernationTerminal,
  productionHibernationIo,
} from "./hibernation-park.js";

// mtime of the pending-AskUserQuestion sidecar, or null when the session never
// asked one. See askUserQuestionStillPending for why mtime and not existence.
// Async because both callers run on the maintenance tick.
async function askInputSidecarMtimeMs(
  sessionId: string,
): Promise<number | null> {
  if (!isSafeStatusSessionId(sessionId)) return null;
  try {
    return (
      await fs.promises.stat(path.join(ASK_INPUT_DIR, `${sessionId}.json`))
    ).mtimeMs;
  } catch {
    return null;
  }
}

// `tmux list-panes -s -t <sess>` emits one line per pane across ALL windows.
// killTmuxSessionAndTree takes the whole tmux SESSION, while every reap gate only
// inspects :0.0 — so a second window or a split (the user's own shell, or another
// live agent) would die on the strength of one idle pane's evidence. Exactly one
// pane means what we inspected is all there is. Unparseable output → not single
// (fail closed).
export function tmuxSessionIsSinglePane(listPanesStdout: string): boolean {
  const panes = listPanesStdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  return panes.length === 1;
}

// The idle clock of a LIVE agent at its prompt. File mtime lies upward: an idle
// Claude Code process refreshes its transcript's mtime about hourly with no new
// content (2026-09-19: 104 of the 117 transcripts touched in one hour belonged
// to live idle panes whose newest real message was 14 to 36 hours old), so a
// clock read from mtime alone called every parked session "active" and the
// reaper retired nothing for a day while 120 agents held 43 GB. The newest REAL
// message is the honest clock; mtime is only the fallback when no message
// carries a timestamp (a codex transcript, a tail of meta lines). This measures
// idleness, never liveness: whether the agent is mid-turn is the pane's and the
// tail's call, and the delivery gates in reapPaneEligibility cover the
// instant between an injected message and the agent's first line about it.
export function transcriptIdleMs(input: {
  mtimeMs: number;
  lastRealTimestampMs: number | null;
  now: number;
}): number {
  if (input.lastRealTimestampMs === null) return input.now - input.mtimeMs;
  return input.now - input.lastRealTimestampMs;
}

// The reason a terminal is NOT safe to reap, or null if it passed every gate.
// On success returns the resolved transcript path + idle age so the caller need
// not re-scan. Cheapest gates first (idle-age before the pane/tail reads).
async function reapBlockReason(
  sessionId: string,
  tmux: string,
  now: number,
): Promise<{ reason: string } | { reason: null; idleHours: number }> {
  const file = findReapTranscript(sessionId, now);
  if (!file) return { reason: "no-transcript" };
  const classifyTail = classifyTranscriptTailFor(file.agentType);
  if (!classifyTail) return { reason: `agent=${file.agentType}` };
  let mtimeMs: number;
  try {
    mtimeMs = (await fs.promises.stat(file.path)).mtimeMs;
  } catch {
    return { reason: "stat-failed" };
  }
  // An old mtime is old for real (a file is never older than its newest line),
  // so it stays the free fast path. A young one proves nothing and is checked
  // against the content — see transcriptIdleMs.
  let tail: string | null = null;
  let idleMs = now - mtimeMs;
  if (idleMs < REAP_IDLE_MS) {
    try {
      tail = await readFileTailAsync(file.path);
    } catch {
      return { reason: "tail-read-failed" };
    }
    idleMs = transcriptIdleMs({
      mtimeMs,
      lastRealTimestampMs: transcriptTailLastRealTimestamp(tail),
      now,
    });
    if (idleMs < REAP_IDLE_MS)
      return { reason: `active-${Math.round(idleMs / 60000)}min` };
  }
  let pane: string;
  try {
    ({ stdout: pane } = await reaperHost().tmuxExec(
      ["capture-pane", "-p", "-J", "-t", tmux + ":0.0", "-S", "-25"],
      { timeout: 4000 },
    ));
  } catch {
    return { reason: "pane-capture-failed" };
  }
  const live = classifyLivePaneFor(file.agentType, pane);
  if (live !== "idle") return { reason: `pane=${live}` };
  if (tail === null) {
    try {
      tail = await readFileTailAsync(file.path);
    } catch {
      return { reason: "tail-read-failed" };
    }
  }
  const turn = classifyTail(tail);
  let idleHours = Math.round(idleMs / 3600000);
  if (turn !== "idle") {
    const lastRealTimestampMs = transcriptTailLastRealTimestamp(tail);
    const askSidecarMtimeMs = await askInputSidecarMtimeMs(sessionId);
    const reapable = danglingUserTurnIsReapable({
      turn,
      lastRealRole: transcriptTailLastRealRole(tail),
      lastRealTimestampMs,
      askSidecarMtimeMs,
      paneIdle: true, // established above — we only reach here when live === "idle"
      now,
    });
    if (!reapable) {
      // Name the AUQ case separately: "transcript=active" on a session that is
      // actually waiting on a question is the misleading log line that hid this.
      return askUserQuestionStillPending(askSidecarMtimeMs, lastRealTimestampMs)
        ? { reason: "pending-question" }
        : { reason: `transcript=${turn}` };
    }
    // Report the age the DECISION used. mtime can be far younger than the content
    // (metadata touches), and logging "idle=16h" for a 325h-dead turn would make
    // the reap look reckless in the audit log.
    idleHours = Math.max(
      idleHours,
      Math.round((now - lastRealTimestampMs!) / 3600000),
    );
  }
  return { reason: null, idleHours };
}

// The one teardown, used for two reasons. A REAP retires a terminal nobody is
// coming back to; a HIBERNATE parks a healthy session to give the machine back
// its resources. Everything up to the kill is identical — that is the point of
// sharing it — and only two things differ after: the status left behind, and
// whether the session keeps beating.
export async function reapOneTerminal(
  sessionId: string,
  tmux: string,
  convId: string | undefined,
  idleHours: number,
  opts: {
    gcWorktree?: boolean;
    parkAs?: "idle" | "hibernated";
    boundary?: HibernationBoundary;
    /** The kill-time recheck: why the pane must now survive, or null. Defaults to "an agent still idle at its prompt". */
    stillReapable?: () => Promise<string | null>;
  } = {},
): Promise<boolean> {
  if (opts.parkAs === "hibernated") {
    return opts.boundary
      ? parkHibernationTerminal(
          sessionId,
          tmux,
          convId,
          idleHours,
          opts.boundary,
        )
      : false;
  }
  // TOCTOU guard: re-confirm the pane is still reapable in the instant before the
  // kill. False here means the pane survived, so no caller may count or report a kill.
  const recheck =
    opts.stillReapable ??
    (async () => {
      const { stdout: pane } = await reaperHost().tmuxExec(
        ["capture-pane", "-p", "-J", "-t", tmux + ":0.0", "-S", "-25"],
        { timeout: 4000 },
      );
      const live = classifyLivePaneFor(
        reaperHost().detectSessionAgentType(sessionId),
        pane,
      );
      return live === "idle" ? null : `pane became "${live}"`;
    });
  try {
    const why = await recheck();
    if (why) {
      reaperLog(`SKIP ${tmux} (${sessionId.slice(0, 8)}): ${why} at kill time`);
      return false;
    }
  } catch {
    reaperLog(`SKIP ${tmux} (${sessionId.slice(0, 8)}): recheck failed`);
    return false;
  }

  // Stop tracking BEFORE the kill so heartbeatHealthCheck can't see the vanished
  // tmux and reconstitute it.
  reaperHost().stopManagedSessionHeartbeat(sessionId);
  resumeSessionCache.delete(sessionId);
  reaperHost().stopCodexPermissionPoller(sessionId);
  // Leave a clean "finished" status rather than letting the heartbeat-staleness
  // path decay a frozen "working" into "stopped"/needs-attention. No session_error
  // (this is a tidy reap, not a crash).
  const syncServiceRef = reaperHost().syncServiceRef();
  if (convId && syncServiceRef) {
    await syncServiceRef
      .updateSessionAgentStatus(convId, "idle")
      .catch(() => {});
  }
  // A dismissed or killed conversation's worktree goes with its terminal when
  // it holds no work (worktreeGc.ts); a stash is a park, and keeps it.
  const gcCwd = opts.gcWorktree
    ? await reaperHost().tmuxPaneCwd(tmux + ":0.0")
    : undefined;
  await reaperHost().killTmuxSessionAndTree(tmux);
  reaperLog(
    `REAPED ${tmux} session=${sessionId.slice(0, 8)} conv=${(convId || "?").slice(0, 12)} idle=${idleHours}h`,
  );
  if (gcCwd) {
    // Before its own tree: that release can take gcCwd away (releaseSessionMadeWorktrees).
    await releaseSessionMadeWorktrees(sessionId, gcCwd, log).catch((err) =>
      log(
        `[WORKTREE-GC] made-worktree release failed: ${String(err).slice(0, 120)}`,
      ),
    );
    const verdict = await releaseSessionWorktree(
      gcCwd,
      log,
      (p) =>
        syncServiceRef && convId
          ? syncServiceRef.isWorktreeShared(convId, p)
          : Promise.reject(new Error("No session roster")),
      runTreesInUseVia(reaperHost().liveWorkflowRunIds),
    ).catch((err) => ({
      action: "kept" as const,
      reason: String(err).slice(0, 120),
    }));
    reaperLog(
      `worktree ${verdict.action}${"reason" in verdict && verdict.reason ? ` (${verdict.reason})` : ""} for ${gcCwd}`,
      false,
    );
  }
  return true;
}

// Engine browsers outlive their agents until something reaps them, and only a
// `cast browser` start used to. Runs as a child so its tmux and ps reads stay
// off this loop; the verb throttles itself, so a slow tick costs nothing extra.
// `ended` names a session this daemon just killed: its tabs close at once.
export async function reapOrphanEngines(ended?: string): Promise<void> {
  const { executablePath, args } = selfExecInfo(
    "browser",
    "reap",
    ...(ended ? ["--ended", ended] : []),
  );
  const { stdout } = await _execFileAsync(executablePath, args, {
    timeout: 60_000,
    env: scrubAgentEnv({ ...process.env }),
  });
  const line = String(stdout ?? "").trim();
  if (line) reaperLog(`engines: ${line}`);
}

export async function reapIdleSimulators(): Promise<void> {
  if (
    process.platform !== "darwin" ||
    (!process.env.SIM_POOL && !fs.existsSync(poolFile()))
  )
    return;
  const { executablePath, args } = selfExecInfo("sim", "reap");
  const { stdout } = await _execFileAsync(executablePath, args, {
    timeout: 120_000,
    env: scrubAgentEnv({ ...process.env }),
  });
  for (const line of String(stdout ?? "").split("\n"))
    if (line.trim() && !/nothing to reap/.test(line))
      reaperLog(`simulators: ${line.trim()}`);
}

export async function reapIdleOrphanTerminals(): Promise<void> {
  const now = Date.now();
  let candidates: ReapCandidate[];
  try {
    const { stdout } = await reaperHost().tmuxExec(
      ["list-sessions", "-F", REAP_LIST_FORMAT],
      { timeout: 5000 },
    );
    candidates = stdout
      .split("\n")
      .map(parseReapCandidateRow)
      .filter((c): c is ReapCandidate => c !== null);
  } catch {
    return;
  }
  if (candidates.length === 0) return;

  const convCache = reaperHost().readConversationCache();
  const skips: string[] = [];
  let reaped = 0,
    deadReaped = 0;
  for (const cand of candidates) {
    // An exited agent's pane is judged by tmux's facts, never the transcript,
    // and has its own pacing: it runs nothing, so no turn can be cut short.
    if (cand.pane && paneAgentExited(cand.pane)) {
      if (deadReaped >= DEAD_PANE_MAX_PER_PASS) {
        skips.push("dead:pass-cap");
        continue;
      }
      const sessionId =
        cand.sessionId ?? (await resolveReapSessionId(cand.tmux));
      if (!sessionId) {
        skips.push("unidentified");
        continue;
      } // never kill what we can't name
      const convId = cand.convId ?? convCache[sessionId];
      const pane = cand.pane;
      const block = async (p: ReapPaneFacts) =>
        deadPaneReapBlock(p, {
          now: Date.now(),
          children: await paneChildCount(p.pid),
          deliveryActive: productionHibernationIo.deliveryActive(
            sessionId,
            convId,
          ),
        });
      const reason = await block(pane);
      if (reason) {
        skips.push(`dead:${reason}`);
        continue;
      }
      const idleHours = Math.round((now - pane.activityMs) / 3600000);
      const killed = await reapOneTerminal(
        sessionId,
        cand.tmux,
        convId,
        idleHours,
        {
          stillReapable: async () => {
            const { stdout } = await reaperHost().tmuxExec(
              [
                "display-message",
                "-p",
                "-t",
                `=${cand.tmux}:0.0`,
                REAP_LIST_FORMAT,
              ],
              { timeout: 4000 },
            );
            const fresh = parseReapCandidateRow(
              stdout.split("\n")[0] ?? "",
            )?.pane;
            if (!fresh) return "pane facts unreadable";
            if (!paneAgentExited(fresh))
              return `an agent is running again (${fresh.command})`;
            return block(fresh);
          },
        },
      );
      if (killed) deadReaped++;
      else skips.push("dead:changed-at-kill");
      continue;
    }
    if (reaped >= REAP_MAX_PER_PASS) {
      skips.push("pass-cap");
      continue;
    }
    const sessionId = cand.sessionId ?? (await resolveReapSessionId(cand.tmux));
    if (!sessionId) {
      skips.push("unidentified");
      continue;
    } // never kill what we can't name
    const verdict = await reapBlockReason(sessionId, cand.tmux, now);
    if (verdict.reason !== null) {
      skips.push(verdict.reason);
      continue;
    }
    const convId = cand.convId ?? convCache[sessionId];
    // A stamped pane is the session's PRIMARY terminal — the one a human may be
    // attached to — so the whole tmux session must also be the single pane we
    // actually inspected. (cc-resume-* shells skip it: nobody attaches to them.)
    if (cand.kind === "stamped") {
      let panes: string;
      try {
        ({ stdout: panes } = await reaperHost().tmuxExec(
          [
            "list-panes",
            "-s",
            "-t",
            cand.tmux,
            "-F",
            "#{window_index}.#{pane_index}",
          ],
          { timeout: 4000 },
        ));
      } catch {
        skips.push("pane-list-failed");
        continue;
      }
      if (!tmuxSessionIsSinglePane(panes)) {
        skips.push("multi-pane");
        continue;
      }
    }
    const syncServiceRef = reaperHost().syncServiceRef();
    const lifecycle =
      convId && syncServiceRef
        ? await syncServiceRef
            .getConversationLifecycle(convId, sessionId)
            .catch(() => null)
        : null;
    const eligibility = reapPaneEligibility(cand.kind, lifecycle, {
      // The in-memory status is empty after every daemon restart until the
      // session speaks again, and one waiting on a long workflow says nothing
      // for hours: fdf643a3 was reaped 2.7 minutes after a restart on
      // 2026-10-05, mid-workflow. Its status file still said "waiting".
      agentStatus: knownAgentStatus(sessionId),
      openBackgroundWork: hasOpenBackgroundWork(sessionId),
      pendingMessages: !!lifecycle?.hasPendingMessages,
      deliveryActive: productionHibernationIo.deliveryActive(sessionId, convId),
      subagentsLive: subagentActiveAgoMs(sessionId) !== Infinity,
      targetLocked:
        reaperHost().tmuxTargetLocks().has(cand.tmux) ||
        reaperHost().tmuxTargetLocks().has(`=${cand.tmux}`),
      resumedAgoMs: now - (lastResumeAt.get(sessionId) ?? -Infinity),
    });
    if (!eligibility.eligible) {
      skips.push(eligibility.reason!);
      continue;
    }
    // A closed session keeps its worktree: it wakes into its own folder.
    const closed =
      !!lifecycle &&
      isClosedSession({
        inbox_closed_at: lifecycle.inboxClosedAt,
        inbox_dismissed_at: lifecycle.inboxDismissedAt,
        inbox_killed_at: lifecycle.inboxKilledAt,
      });
    const gcWorktree =
      cand.kind === "stamped" &&
      !closed &&
      !!(lifecycle?.inboxKilledAt || lifecycle?.inboxDismissedAt);
    if (
      await reapOneTerminal(sessionId, cand.tmux, convId, verdict.idleHours, {
        gcWorktree,
      })
    )
      reaped++;
    else skips.push("busy-at-kill");
  }
  // Every pass leaves a line: without it the skip reasons were invisible and a
  // reaper that had quietly stopped reaping looked identical to one with nothing
  // to do. File-only (mirror=false) — this fires every ~5 min.
  reaperLog(
    `pass: ${candidates.length} candidates, reaped ${reaped}, exited panes reaped ${deadReaped}, skipped: ${summarizeReapSkips(skips)}`,
    false,
  );
}
