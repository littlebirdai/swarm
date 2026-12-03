import { type HookStatusData } from "./transcript-pass-state.js";
import {
  managedHeartbeatSessions,
  resumeSessionCache,
  hibernationInFlight,
  lastResumeAt,
  type HibernationReservation,
  expectedHibernationExits,
} from "./resume-state.js";
import { subagentActiveAgoMs } from "./subagent-links.js";
import { readIngestWindow } from "./transcriptWindow.js";
import {
  pendingOpenTasksChanged,
  sendAgentStatus,
} from "./agent-status-send.js";
import { knownAgentStatus } from "./hook-status-ingress.js";
import * as fs from "fs";
import * as path from "path";
import { execFileAsync as _execFileAsync } from "./proc.js";
import {
  descendantRows,
  snapshotProcessTableAsync,
  type ProcRow,
} from "./processTable.js";
import {
  HIBERNATE_MAX_PER_PASS,
  agentForeignDescendants,
  hibernationBlockReason,
  type HibernationCandidate,
} from "./hibernation.js";
import type { HibernationPassIo, HibernationTarget } from "./hibernation-io.js";
import {
  HibernationWorkScan,
  subagentFilesAccounted,
} from "./hibernationWork.js";
import {
  argvSessionId,
  judgeProcessIdentity,
} from "./sessionProcessMatcher.js";
import { SyncService } from "./syncService.js";
import { yieldScanBatch } from "./scanBatch.js";
import type { AgentStatus } from "@codecast/sessions/agentStatus";
import { log, logConvexFailure } from "./daemon-log.js";
import {
  sessionFileIndexReady,
  sessionFileIndexHome,
  codexRolloutIndex,
  ensureSessionFileIndex,
} from "./session-file-index.js";
import {
  pendingOpenTaskReports,
  SCAN_CHUNK_BYTES,
} from "./open-task-verification.js";
import { reaperHost } from "./reaper-host.js";
import { tmuxSessionIsSinglePane } from "./orphan-reaper.js";
import { findReapTranscript } from "./orphan-reap-policy.js";
import { hibernationRefusalReason } from "./hibernation-pass.js";

export const hibernationEvidenceJobs = new Map<
  string,
  Promise<string | null>
>();

// Jobs whose attempt passed its deadline. Such a job can never commit a park
// (beginCommit sees the cancelled reservation), so it stops counting against
// the per-pass fan-out: on a loaded machine a Convex read or a ps scan inside
// it can hang for many minutes, and five of those held every slot and refused
// every park as evidence-busy for a whole day (2026-10-09). It still holds its
// own session, and the ceiling below bounds how many hung reads pile up.
export const abandonedEvidenceJobs = new Set<Promise<string | null>>();

export const HIBERNATE_ABANDONED_EVIDENCE_MAX = 4 * HIBERNATE_MAX_PER_PASS;

export const HIBERNATION_ATTEMPT_TIMEOUT_MS = 15_000;

export function deferHibernationHookStop(
  sessionId: string,
  status: AgentStatus,
  replay: () => void,
): boolean {
  const expected = expectedHibernationExits.get(sessionId);
  if (!expected || status !== "stopped") return false;
  if (expected.phase === "committing") expected.replayStop = replay;
  return true;
}

export function publishHookStatus(
  sync: SyncService,
  conversationId: string,
  sessionId: string,
  data: HookStatusData,
  statusChanged: boolean,
  modeChanged = false,
  settleKindChanged = false,
): void {
  if (
    deferHibernationHookStop(sessionId, data.status, () =>
      publishHookStatus(
        sync,
        conversationId,
        sessionId,
        data,
        statusChanged,
        modeChanged,
        settleKindChanged,
      ),
    )
  )
    return;
  // settleKindChanged: the KIND of the settle can move while its status does
  // not — a boundary idle followed by a real idle, or two turns of a
  // background-task session that both settle as "waiting". Both must reach the
  // server, or the real settle inherits the boundary's exemption and the
  // second turn never announces (ct-49533).
  if (
    statusChanged ||
    modeChanged ||
    settleKindChanged ||
    pendingOpenTasksChanged(sessionId)
  ) {
    sendAgentStatus(
      sync,
      conversationId,
      sessionId,
      data.status,
      data.ts * 1000,
      data.permission_mode,
      undefined,
      { sessionBoundary: data.session_boundary },
    );
  } else pendingOpenTaskReports.delete(sessionId);
  if (data.status === "stopped" && statusChanged) {
    const restartTs = reaperHost().restartingSessionIds().get(sessionId);
    if (
      !restartTs ||
      Date.now() - restartTs >= reaperHost().RESTART_GUARD_TTL_MS()
    ) {
      log(
        `[COMPLETE] conv=${conversationId.slice(0, 12)} sid=${sessionId.slice(0, 8)} via=hook-stopped`,
      );
      void sync.markSessionCompleted(conversationId).catch(logConvexFailure);
    }
  }
}

const HIBERNATION_PANE_FORMAT =
  "#{session_id}|#{pane_id}|#{pane_pid}|#{session_name}|#{session_attached}|#{@codecast_session_id}|#{@codecast_conversation_id}|#{pane_dead}";

// Why inspectHibernationTarget last refused a session, so a dry run can say
// which rule stopped a park instead of only "target-unverified". Written on
// the refusal, read by the preview on the same tick; bounded because a machine
// with thousands of sessions would otherwise keep every id forever.
const lastTargetRefusal = new Map<string, string>();

function refuseTarget(sessionId: string, reason: string): null {
  if (lastTargetRefusal.size > 2000) lastTargetRefusal.clear();
  lastTargetRefusal.set(sessionId, reason);
  return null;
}

/** The named reason, once. Absent when the refusal came from somewhere else. */
export function takeTargetRefusal(sessionId: string): string | null {
  const reason = lastTargetRefusal.get(sessionId) ?? null;
  lastTargetRefusal.delete(sessionId);
  return reason;
}

/**
 * The process in this pane that IS the agent, or null when nothing there
 * proves it. Either the pane's own process names the session on its command
 * line, or the pane holds exactly one other process and that one names it —
 * the shape the daemon creates, since it starts an agent inside a login shell.
 *
 * Exactly one is the point. A pane running a second thing is a pane somebody
 * is using, and the park kills the whole pane, so anything ambiguous refuses.
 */
export function resolveAgentPid(
  procs: ProcRow[],
  panePid: number,
  paneCommand: string,
  sessionId: string,
): number | null {
  if (argvSessionId(paneCommand) === sessionId) return panePid;
  // The shell's own children, not its whole tree: the agent's MCP servers and
  // tool shells are the agent's, and counting them refused every pane whose
  // agent had started one (2026-10-01: all six legacy panes the fleet
  // migration picked, and the hibernation pass's argv-session-mismatch skips).
  const under = descendantRows(procs, panePid).filter(
    (p) => p.ppid === panePid,
  );
  if (under.length !== 1) return null;
  return argvSessionId(under[0].command) === sessionId ? under[0].pid : null;
}

export async function inspectHibernationTarget(
  sessionId: string,
  tmux: string,
  conversationId: string,
  registryDir?: string,
): Promise<HibernationTarget | null> {
  if (!reaperHost().validateTmuxTarget(tmux))
    return refuseTarget(sessionId, "bad-tmux-name");
  await ensureSessionFileIndex();
  if (
    !sessionFileIndexReady ||
    sessionFileIndexHome !== (process.env.HOME || "") ||
    codexRolloutIndex?.has(sessionId)
  )
    return refuseTarget(sessionId, "session-index-cold");
  try {
    const service = await reaperHost().ensureSessionProcess();
    if (await service.hasCodexOwnershipRollout(sessionId))
      return refuseTarget(sessionId, "codex-owned");
  } catch {
    return refuseTarget(sessionId, "codex-ownership-unreadable");
  }
  const { stdout } = await reaperHost().tmuxExec(
    ["list-panes", "-s", "-t", `=${tmux}`, "-F", HIBERNATION_PANE_FORMAT],
    { timeout: 3000 },
  );
  if (!tmuxSessionIsSinglePane(stdout))
    return refuseTarget(sessionId, "multi-pane");
  const [
    session,
    pane,
    rawPid,
    name,
    attached,
    stamp,
    conversationStamp,
    dead,
  ] = stdout.trim().split("|");
  if (
    !/^\$\d+$/.test(session) ||
    !/^%\d+$/.test(pane) ||
    name !== tmux ||
    attached !== "0" ||
    dead !== "0"
  )
    return refuseTarget(sessionId, "pane-facts-changed");
  if (stamp && stamp !== sessionId)
    return refuseTarget(sessionId, "stamp-mismatch");
  if (conversationStamp && conversationStamp !== conversationId)
    return refuseTarget(sessionId, "stamp-mismatch");
  const panePid = Number(rawPid);
  if (!Number.isInteger(panePid) || panePid <= 1 || panePid === process.pid)
    return refuseTarget(sessionId, "pane-pid-implausible");
  // The pane's own process is not always the agent. The daemon starts an agent
  // INSIDE a login shell, so tmux's pane_pid is that shell and the agent is its
  // one child: on 2026-09-18 all 69 agent panes on this machine had that shape
  // and none had the agent on top, so reading the pane process alone refused
  // every session as "argv-session-mismatch" and nothing could ever park.
  // Follow one level down, and only when the shell holds exactly one process
  // and that process names this session on its own command line.
  const resolving = await snapshotProcessTableAsync({ timeout: 3000 });
  const paneRow = resolving.find((p) => p.pid === panePid);
  if (!paneRow || paneRow.uid !== process.getuid?.())
    return refuseTarget(sessionId, "process-not-ours");
  const agentPid = resolveAgentPid(
    resolving,
    panePid,
    paneRow.command,
    sessionId,
  );
  if (agentPid === null)
    return refuseTarget(sessionId, "argv-session-mismatch");
  const { stdout: identity } = await _execFileAsync(
    "ps",
    ["-p", String(agentPid), "-o", "lstart=,uid=,command="],
    { timeout: 3000 },
  );
  const match = identity
    .trim()
    .match(/^(\S+\s+\S+\s+\d+\s+\S+\s+\d+)\s+(\d+)\s+(.+)$/);
  if (!match || process.getuid?.() !== Number(match[2]))
    return refuseTarget(sessionId, "process-not-ours");
  const argvId = argvSessionId(match[3]);
  if (argvId !== sessionId)
    return refuseTarget(sessionId, "argv-session-mismatch");
  const processStartSec = Date.parse(match[1]) / 1000;
  if (!Number.isFinite(processStartSec))
    return refuseTarget(sessionId, "process-start-unreadable");
  const claims = await reaperHost().hookClaimsForPid(agentPid, {
    fresh: true,
    registryDir,
  });
  if (
    !claims ||
    judgeProcessIdentity({ sessionId, argvId, claims, processStartSec })
      .verdict !== "owned"
  )
    return refuseTarget(sessionId, "process-not-owned");
  const newestClaim = claims.reduce(
    (latest, claim) => Math.max(latest, claim.ts),
    -Infinity,
  );
  if (
    claims.some(
      (c) =>
        c.ts >= processStartSec - 5 &&
        c.sessionId !== sessionId &&
        c.ts === newestClaim,
    )
  )
    return refuseTarget(sessionId, "process-claimed-by-other");
  if (!(await hibernationChildHistoryIsClear(sessionId))) return null; // reason recorded inside
  // Read the table again, after the slow checks above, and make the final
  // judgement on that one: the agent must still be there, still be ours, still
  // name this session, and still be running nothing of its own.
  const procs = await snapshotProcessTableAsync({ timeout: 3000 });
  const root = procs.find((p) => p.pid === agentPid);
  if (
    !root ||
    root.uid !== process.getuid?.() ||
    argvSessionId(root.command) !== sessionId
  )
    return refuseTarget(sessionId, "process-vanished");
  // The common refusal, named here so a dry run can say it. The park judges
  // the whole set it will kill (parkPlanRefusal) once it holds that set.
  if (agentForeignDescendants(procs, agentPid).length > 0)
    return refuseTarget(sessionId, "agent-has-children");
  return {
    session,
    pane,
    pid: panePid,
    agentPid,
    start: match[1],
    stamp,
    conversationStamp,
  };
}

async function hibernationChildHistoryIsClear(
  sessionId: string,
): Promise<boolean> {
  if (subagentActiveAgoMs(sessionId) !== Infinity) {
    refuseTarget(sessionId, "live-subagents");
    return false;
  }
  const file = findReapTranscript(sessionId);
  if (!file || file.agentType !== "claude") {
    refuseTarget(sessionId, "not-a-claude-transcript");
    return false;
  }
  const dir = path.join(path.dirname(file.path), sessionId, "subagents");
  let subagentFiles: string[] = [];
  try {
    subagentFiles = await fs.promises.readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      refuseTarget(sessionId, "subagent-dir-unreadable");
      return false;
    }
  }
  // Read it a window at a time, the way primeOpenTaskScan reads the same file
  // for the same kind of question. Reading it whole instead cost 111 MB of heap
  // on a 55 MB transcript, which is why this gate used to refuse anything over
  // 1 MB rather than answer — and 63% of live transcripts here are over it, so
  // the biggest sessions, the ones worth parking most, could never park.
  const work = new HibernationWorkScan(sessionId);
  const stat = await fs.promises.stat(file.path);
  for (let at = 0; at < stat.size;) {
    const { content, bytesConsumed } = await readIngestWindow(
      file.path,
      at,
      stat.size - at,
      { step: SCAN_CHUNK_BYTES },
    );
    if (!bytesConsumed) {
      refuseTarget(sessionId, "transcript-incomplete");
      return false;
    }
    for (const line of content.split("\n")) {
      if (!line.trim()) continue;
      work.consume(JSON.parse(line));
    }
    at += bytesConsumed;
    await yieldScanBatch();
  }
  // The file must not have moved under the scan: a window read after an append
  // would have covered bytes the earlier windows never saw.
  const after = await fs.promises.stat(file.path);
  if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) {
    refuseTarget(sessionId, "transcript-changed-while-read");
    return false;
  }
  const reason = work.reason();
  if (reason) {
    refuseTarget(sessionId, reason);
    return false;
  }
  // A subagent's transcript is fine to leave behind once the scan saw that
  // agent launched and ended; any other file there is a subagent nothing in
  // this transcript accounts for (a forked skill, a teammate), so it refuses.
  if (!subagentFilesAccounted(subagentFiles, work)) {
    refuseTarget(sessionId, "has-subagent-history");
    return false;
  }
  return true;
}

export function hibernationLocalUnchanged(
  cand: HibernationCandidate,
  io: HibernationPassIo,
  reservation: HibernationReservation,
): boolean {
  if (
    reservation.cancelled ||
    hibernationInFlight.get(cand.sessionId) !== reservation
  )
    return false;
  if (
    resumeSessionCache.get(cand.sessionId) !== cand.tmux ||
    !managedHeartbeatSessions.has(cand.sessionId)
  )
    return false;
  if (
    io.promptOpen?.(cand.sessionId) ||
    knownAgentStatus(cand.sessionId) !== cand.status
  )
    return false;
  const cachedConv = io.conversationIds()[cand.sessionId];
  if (cachedConv && cachedConv !== cand.conversationId) return false;
  const fresh = {
    ...cand,
    sharedPane:
      [...resumeSessionCache.values()].filter((tmux) => tmux === cand.tmux)
        .length !== 1,
    subagentActiveAgoMs: io.subagentActiveAgoMs(cand.sessionId),
    resumedAgoMs: io.now() - (lastResumeAt.get(cand.sessionId) ?? -Infinity),
    messagesInFlight: io.deliveryActive(cand.sessionId, cand.conversationId),
  };
  return hibernationBlockReason(fresh) === null;
}

/**
 * Why this session would refuse the park, or null when it would be taken.
 *
 * Every gate the real attempt applies, in the same order, minus the two that
 * cannot run without committing: the in-flight reservation and the boundary
 * re-validation at the kill. Both of those only ever ADD refusals, so a
 * preview over-reports and never under-reports — the safe direction for a
 * number somebody reads before switching the thing on.
 */
export async function previewHibernation(
  cand: HibernationCandidate,
  io: HibernationPassIo,
): Promise<string | null> {
  const refusal = await hibernationRefusalReason(cand, io);
  if (refusal) return refusal;
  if (await io.inspectTarget(cand.sessionId, cand.tmux, cand.conversationId!))
    return null;
  return takeTargetRefusal(cand.sessionId) ?? "target-unverified";
}
