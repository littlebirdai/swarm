import { sessionProcessCache } from "./transcript-pass-state.js";
import {
  managedHeartbeatSessions,
  resumeInFlight,
  resumeSessionCache,
  hibernationInFlight,
  lastResumeAt,
  type HibernationReservation,
  expectedHibernationExits,
  type HibernationExit,
} from "./resume-state.js";
import { subagentActiveAgoMs } from "./subagent-links.js";
import * as memoryParking from "./memory-parking.js";
import { lastSentAgentStatus } from "./turn-markers.js";
import { ASK_INPUT_DIR } from "./hook-status-ingress.js";
import * as fs from "fs";
import * as path from "path";
import { snapshotProcessTableAsync } from "./processTable.js";
import {
  DEFAULT_HIBERNATE_IDLE_MS,
  DEFAULT_MAX_LIVE_SESSIONS,
  HIBERNATE_MAX_PER_PASS,
  parkTargetsBeyondAgent,
  type HibernationCandidate,
} from "./hibernation.js";
import type {
  HibernationBoundary,
  HibernationPassIo,
  HibernationTarget,
} from "./hibernation-io.js";
import { planSessionTeardown } from "./sessionProcessMatcher.js";
import { SyncService } from "./syncService.js";
import { withTmuxSession } from "./tmuxRoute.js";
import { classifyLivePaneFor } from "./tmuxPaneState.js";
import type { AgentStatus } from "@codecast/sessions/agentStatus";
import { log } from "./daemon-log.js";
import {
  readFileTailAsync,
  transcriptTailLastRealTimestamp,
} from "./transcript-turn-status.js";
import { reaperHost, type ReaperHost } from "./reaper-host.js";
import {
  hibernationEvidenceJobs,
  abandonedEvidenceJobs,
  HIBERNATE_ABANDONED_EVIDENCE_MAX,
  HIBERNATION_ATTEMPT_TIMEOUT_MS,
  hibernationLocalUnchanged,
  takeTargetRefusal,
  inspectHibernationTarget,
} from "./hibernation-target.js";
import { hibernationRefusalReason } from "./hibernation-pass.js";
import { reaperLog, findReapTranscript } from "./orphan-reap-policy.js";
import { reapOneTerminal } from "./orphan-reaper.js";

export async function attemptHibernation(
  cand: HibernationCandidate,
  io: HibernationPassIo,
): Promise<string | null> {
  if (
    hibernationInFlight.has(cand.sessionId) ||
    hibernationEvidenceJobs.has(cand.sessionId) ||
    reaperHost().tmuxTargetLocks().has(cand.tmux)
  )
    return "in-flight-messages";
  if (
    hibernationEvidenceJobs.size - abandonedEvidenceJobs.size >=
      HIBERNATE_MAX_PER_PASS ||
    abandonedEvidenceJobs.size >= HIBERNATE_ABANDONED_EVIDENCE_MAX
  )
    return "evidence-busy";
  let release!: () => void;
  let revoke!: () => void;
  const revoked = new Promise<void>((resolve) => {
    revoke = resolve;
  });
  const reservation: HibernationReservation = {
    done: new Promise<void>((resolve) => {
      release = resolve;
    }),
    cancelled: false,
    committing: false,
    cancel: () => {
      reservation.cancelled = true;
      if (!reservation.committing) revoke();
    },
  };
  const lockTargets = [cand.tmux, `=${cand.tmux}`];
  if (lockTargets.some((target) => reaperHost().tmuxTargetLocks().has(target)))
    return "in-flight-messages";
  hibernationInFlight.set(cand.sessionId, reservation);
  for (const target of lockTargets)
    reaperHost().tmuxTargetLocks().set(target, reservation.done);
  const deadline = setTimeout(
    () => reservation.cancel(),
    Math.min(
      io.attemptTimeoutMs ?? HIBERNATION_ATTEMPT_TIMEOUT_MS,
      HIBERNATION_ATTEMPT_TIMEOUT_MS,
    ),
  );
  // Pane and session ids repeat across tmux servers, so every id this attempt
  // reads or targets stays on the server the session lives on (tmuxRoute.ts).
  const work = Promise.resolve()
    .then(() =>
      withTmuxSession(cand.tmux, async () => {
        const refusal = await hibernationRefusalReason(cand, io);
        if (refusal) return refusal;
        if (!hibernationLocalUnchanged(cand, io, reservation))
          return "evidence-changed";
        const target = await io.inspectTarget(
          cand.sessionId,
          cand.tmux,
          cand.conversationId!,
        );
        if (!target)
          return takeTargetRefusal(cand.sessionId) ?? "target-unverified";
        if (!hibernationLocalUnchanged(cand, io, reservation))
          return "evidence-changed";
        for (const alias of [target.session, target.pane]) {
          if (reaperHost().tmuxTargetLocks().has(alias))
            return "in-flight-messages";
          reaperHost().tmuxTargetLocks().set(alias, reservation.done);
          lockTargets.push(alias);
        }
        const boundary: HibernationBoundary = {
          target,
          terminal: io.terminal,
          beginCommit: () => {
            if (!hibernationLocalUnchanged(cand, io, reservation)) return false;
            clearTimeout(deadline);
            reservation.committing = true;
            return true;
          },
          unchanged: () => hibernationLocalUnchanged(cand, io, reservation),
          revalidate: async () => {
            if (!hibernationLocalUnchanged(cand, io, reservation)) return false;
            if (await hibernationRefusalReason(cand, io)) return false;
            const attached = await io.tmuxSessions();
            if (attached.get(cand.tmux) !== 0) return false;
            const current = await io.inspectTarget(
              cand.sessionId,
              cand.tmux,
              cand.conversationId!,
            );
            return (
              JSON.stringify(current) === JSON.stringify(target) &&
              hibernationLocalUnchanged(cand, io, reservation)
            );
          },
        };
        if (!(await boundary.revalidate())) return "evidence-changed";
        return (await io.park(
          cand.sessionId,
          cand.tmux,
          cand.conversationId,
          Math.round(cand.awakeIdleMs / 3600000),
          boundary,
        ))
          ? null
          : "teardown-refused";
      }),
    )
    .catch((err) => {
      log(`[HIBERNATE] refused ${cand.sessionId}: ${String(err)}`);
      return memoryParking.parkingEvidenceFailure(err);
    })
    .finally(() => {
      abandonedEvidenceJobs.delete(work);
      if (hibernationEvidenceJobs.get(cand.sessionId) === work)
        hibernationEvidenceJobs.delete(cand.sessionId);
    });
  hibernationEvidenceJobs.set(cand.sessionId, work);
  try {
    return await Promise.race([
      work,
      revoked.then(() => {
        if (hibernationEvidenceJobs.get(cand.sessionId) === work)
          abandonedEvidenceJobs.add(work);
        return "evidence-cancelled";
      }),
    ]);
  } finally {
    clearTimeout(deadline);
    reservation.cancelled = true;
    if (hibernationInFlight.get(cand.sessionId) === reservation)
      hibernationInFlight.delete(cand.sessionId);
    for (const target of lockTargets) {
      if (reaperHost().tmuxTargetLocks().get(target) === reservation.done)
        reaperHost().tmuxTargetLocks().delete(target);
    }
    release();
  }
}

/**
 * Why the park must not stop what `plan` lists, or null when all of it is the
 * pane, the agent and the agent's own processes. Judged on the very plan the
 * park will stop, not a second read of it: under load a tmux read fails and a
 * second plan comes back smaller, missing a side session the first one holds.
 * The agent's side sessions always refuse: the park kills them by name, with
 * whatever runs in them.
 */
export async function parkPlanRefusal(
  plan: Awaited<ReturnType<ReaperHost["tmuxSessionReapPlan"]>> | null,
  target: HibernationTarget,
): Promise<string | null> {
  if (!plan || !plan.complete || !plan.panePids.includes(target.pid))
    return "kill-set-unreadable";
  if (plan.sideSessions.length) return "park-reaches-side-sessions";
  const procs = await snapshotProcessTableAsync({ timeout: 3000 });
  const server = plan.serverPid
    ? {
        pid: plan.serverPid,
        panes: plan.roots.filter((pid) => pid !== plan.serverPid),
      }
    : undefined;
  return parkTargetsBeyondAgent(plan.targets, procs, {
    panePid: target.pid,
    agentPid: target.agentPid,
    server,
  }).length
    ? "park-reaches-beyond-agent"
    : null;
}

export async function parkHibernationTerminal(
  sessionId: string,
  tmux: string,
  convId: string | undefined,
  idleHours: number,
  boundary: HibernationBoundary,
  ops: {
    reapPlan?: ReaperHost["tmuxSessionReapPlan"];
    planRefusal?: typeof parkPlanRefusal;
  } = {},
): Promise<boolean> {
  const { target } = boundary;
  const { stdout: pane } = await boundary.terminal([
    "capture-pane",
    "-p",
    "-J",
    "-t",
    target.pane,
    "-S",
    "-25",
  ]);
  if (
    classifyLivePaneFor(
      reaperHost().detectSessionAgentType(sessionId),
      pane,
    ) !== "idle"
  )
    return false;
  // What the session started, read while the pane still roots it: once the
  // pane is gone its tool shells, MCP servers and the tmux sessions its agent
  // opened have no parent left to find them by. Stopped only once parked, and
  // only what a fresh table still shows unchanged.
  const leftovers = await (ops.reapPlan ?? reaperHost().tmuxSessionReapPlan)(
    tmux,
  ).catch(() => null);
  const refusal = await (ops.planRefusal ?? parkPlanRefusal)(
    leftovers,
    target,
  ).catch(() => "kill-set-unreadable");
  if (refusal) {
    reaperLog(`HIBERNATE refused ${tmux}: ${refusal}`, false);
    return false;
  }
  if (!(await boundary.revalidate()) || !boundary.unchanged()) return false;
  const checks = [
    `#{==:#{session_id},${target.session}}`,
    `#{==:#{pane_id},${target.pane}}`,
    `#{==:#{pane_pid},${target.pid}}`,
    "#{==:#{session_attached},0}",
    "#{==:#{session_windows},1}",
    "#{==:#{window_panes},1}",
    "#{==:#{pane_dead},0}",
    `#{==:#{@codecast_session_id},${target.stamp}}`,
    `#{==:#{@codecast_conversation_id},${target.conversationStamp}}`,
  ];
  const condition = checks.reduce((a, b) => `#{&&:${a},${b}}`);
  if (!boundary.beginCommit()) return false;
  const expected: HibernationExit = { phase: "committing" };
  expectedHibernationExits.set(sessionId, expected);
  let killed = false;
  try {
    const { stdout } = await boundary.terminal([
      "if-shell",
      "-F",
      "-t",
      target.pane,
      condition,
      `kill-pane -t ${target.pane} ; display-message -p parked`,
      "display-message -p refused",
    ]);
    if (stdout.trim() !== "parked") return false;
    killed = true;
    sessionProcessCache.delete(sessionId);
    expected.phase = "parked";
    delete expected.replayStop;
    const remaining = await boundary
      .terminal(["list-panes", "-a", "-F", "#{pane_id}"])
      .catch((error) => {
        // "no current target" joins the others: killing the last pane can leave a
        // server with no sessions at all, and tmux says so with that phrase
        // instead. All four mean the same thing here — no pane remains, which is
        // exactly what the check below is asking about (ct-49537's descendant
        // kill makes the empty-server case ordinary rather than rare).
        if (
          /no server running on|no sessions|no current target|error connecting to .*\(No such file or directory\)/i.test(
            String(error),
          )
        )
          return { stdout: "" };
        throw error;
      });
    if (remaining.stdout.trim().split("\n").includes(target.pane)) return false;
    if (!boundary.unchanged()) return false;
  } finally {
    if (killed && resumeSessionCache.get(sessionId) === tmux)
      resumeSessionCache.delete(sessionId);
    if (
      expected.phase !== "parked" &&
      expectedHibernationExits.get(sessionId) === expected
    ) {
      expectedHibernationExits.delete(sessionId);
      expected.replayStop?.();
    }
  }
  const stopped = await reaperHost()
    .stopReapPlan(leftovers!, { recheck: true })
    .catch(() => 0);
  await reaperHost().closeReapPlanTmux(leftovers!);
  if (stopped)
    reaperLog(
      `HIBERNATE stopped ${stopped} process(es) ${tmux} left running`,
      false,
    );
  reaperHost().stopCodexPermissionPoller(sessionId);
  resumeSessionCache.delete(sessionId);
  reaperHost().hibernatedSessions().add(sessionId);
  reaperHost().hibernationStampCleared().delete(sessionId);
  lastSentAgentStatus.set(sessionId, "hibernated");
  reaperHost().ensureManagedSessionHeartbeat(sessionId);
  if (convId) reaperHost().queueHibernationStamp(sessionId, convId, Date.now());
  reaperLog(
    `HIBERNATED ${tmux} session=${sessionId.slice(0, 8)} conv=${(convId || "?").slice(0, 12)} idle=${idleHours}h`,
  );
  return true;
}

export const parkHibernationTerminalForTests = parkHibernationTerminal;

export const productionHibernationIo: HibernationPassIo = {
  get ownedPilot() {
    return reaperHost().codexOwnedPilot();
  },
  terminal: (args) =>
    reaperHost().tmuxExec(args, { timeout: 3000, killSignal: "SIGKILL" }),
  policy: () => ({
    // The cached config, never readConfig: that is a synchronous file read and
    // this runs on the maintenance tick.
    maxLive:
      reaperHost().activeConfig()?.max_live_sessions ??
      DEFAULT_MAX_LIVE_SESSIONS,
    idleMs:
      reaperHost().activeConfig()?.hibernate_idle_ms ??
      DEFAULT_HIBERNATE_IDLE_MS,
    maxPerPass: HIBERNATE_MAX_PER_PASS,
    dryRun: reaperHost().activeConfig()?.hibernate_dry_run === true,
  }),
  // Its own listing rather than the reaper's rows from the same tick, for one
  // reason: REAP_LIST_FORMAT carries no session_attached, so those rows cannot
  // answer the attached client rule, which is the rule that keeps the pane a
  // human is watching alive. Sharing them would mean changing the reaper's
  // format and its parser, which is safety critical code, to save one async
  // tmux call every five minutes that only runs when the knobs are on.
  tmuxSessions: async () => {
    const attached = new Map<string, number>();
    const { stdout } = await reaperHost().tmuxExec(
      ["list-sessions", "-F", "#{session_name}|#{session_attached}"],
      { timeout: 5000 },
    );
    for (const line of stdout.split("\n")) {
      const [name, count] = line.trim().split("|");
      if (name)
        attached.set(name, count && /^\d+$/.test(count) ? Number(count) : NaN);
    }
    return attached;
  },
  awakeIdleMs: (sessionId) => reaperHost().getSessionAwakeIdleMs(sessionId),
  subagentActiveAgoMs: (sessionId) => subagentActiveAgoMs(sessionId),
  conversationIds: () => reaperHost().readConversationCache(),
  askSidecarMtimeMs: async (sessionId) => {
    try {
      return (
        await fs.promises.stat(path.join(ASK_INPUT_DIR, `${sessionId}.json`))
      ).mtimeMs;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  },
  transcriptLastRealMs: async (sessionId) => {
    const file = findReapTranscript(sessionId);
    if (!file) return null;
    try {
      return transcriptTailLastRealTimestamp(
        await readFileTailAsync(file.path),
      );
    } catch {
      return null;
    }
  },
  lifecycle: async (conversationId, sessionId) => {
    const syncServiceRef = reaperHost().syncServiceRef();
    return syncServiceRef
      ? await syncServiceRef
          .getConversationLifecycle(conversationId)
          .catch(() => null)
      : null;
  },
  canReapPidTree: async (sessionId) =>
    planSessionTeardown(
      await reaperHost().acquireSessionProcessOwnership(sessionId),
    ).reapPidTree,
  deliveryActive: (sessionId) => resumeInFlight.has(sessionId),
  inspectTarget: inspectHibernationTarget,
  park: (sessionId, tmux, convId, idleHours, boundary) =>
    reapOneTerminal(sessionId, tmux, convId, idleHours, {
      parkAs: "hibernated",
      boundary,
    }),
  now: () => Date.now(),
};

/** Test seam: install a stand-in sync service so a test can read the status
 *  writes a park and a wake produce. Pass null to remove it again. */
export function setSyncServiceForTests(service: SyncService | null): void {
  reaperHost().setSyncServiceRef(service);
}

/** Test seam: register a live pane the way a resume would, so a test can build
 *  a fleet for the pass to look at. `facts` sets the two things the policy reads
 *  from daemon memory rather than from the io. Pass null to forget the session. */
export function trackSessionPaneForTests(
  sessionId: string,
  tmux: string | null,
  facts: { status?: AgentStatus; resumedAt?: number; parked?: boolean } = {},
): void {
  if (tmux === null) {
    resumeSessionCache.delete(sessionId);
    sessionProcessCache.delete(sessionId);
    managedHeartbeatSessions.delete(sessionId);
    reaperHost().forgetHibernationPark(sessionId);
    lastSentAgentStatus.delete(sessionId);
    lastResumeAt.delete(sessionId);
    return;
  }
  resumeSessionCache.set(sessionId, tmux);
  managedHeartbeatSessions.add(sessionId);
  // `parked` stands in for a park this daemon did, which only a real teardown
  // sets: the pass tests stub io.park, so without it nothing local is marked.
  if (facts.parked) {
    reaperHost().hibernatedSessions().add(sessionId);
    reaperHost().hibernationStampCleared().delete(sessionId);
  }
  if (facts.status) {
    const parking = hibernationInFlight.get(sessionId);
    if (parking && lastSentAgentStatus.get(sessionId) !== facts.status)
      parking.cancel();
    lastSentAgentStatus.set(sessionId, facts.status);
  }
  if (facts.resumedAt !== undefined)
    lastResumeAt.set(sessionId, facts.resumedAt);
}

/** Test seam: what the daemon believes about one session's pane. `beating` is
 *  the load-bearing one — a parked session that stops beating is deleted by the
 *  server's stale-row cron within the hour. */
export function sessionParkStateForTests(sessionId: string): {
  parked: boolean;
  beating: boolean;
  paneTracked: boolean;
  status?: AgentStatus;
} {
  return {
    parked: reaperHost().hibernatedSessions().has(sessionId),
    beating: managedHeartbeatSessions.has(sessionId),
    paneTracked: resumeSessionCache.has(sessionId),
    status: lastSentAgentStatus.get(sessionId),
  };
}
