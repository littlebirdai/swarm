import { sessionProcessCache } from "./transcript-pass-state.js";
import {
  managedHeartbeatSessions,
  resumeSessionCache,
  lastResumeAt,
} from "./resume-state.js";
import { autoResumeSession } from "./auto-resume.js";
import * as memoryParking from "./memory-parking.js";
import { lastHeartbeatLogged } from "./turn-markers.js";
import { knownAgentStatus } from "./hook-status-ingress.js";
import * as fs from "fs";
import {
  hibernationBlockReason,
  pruneHibernationRefusals,
  rememberHibernationRefusal,
  runHibernationSelection,
  type HibernationCandidate,
  type HibernationRetry,
} from "./hibernation.js";
import type { HibernationPassIo } from "./hibernation-io.js";
import { liveClaudeSessions } from "./ccLiveGate.js";
import { FLEET_GATE_ACCOUNT, fleetStoreLaunches } from "./ccAccounts.js";
import { hasTmux } from "./tmux.js";
import { readTitleCache } from "./titleCache.js";
import { log } from "./daemon-log.js";
import { findSessionJsonlPath } from "./session-file-index.js";
import {
  readFileTailAsync,
  transcriptTailLastRealTimestamp,
} from "./transcript-turn-status.js";
import { reaperHost } from "./reaper-host.js";
import {
  askUserQuestionStillPending,
  reaperLog,
  summarizeReapSkips,
} from "./orphan-reap-policy.js";
import {
  productionHibernationIo,
  attemptHibernation,
} from "./hibernation-park.js";
import { transcriptIdleMs } from "./orphan-reaper.js";
import { previewHibernation } from "./hibernation-target.js";

/**
 * Every live session with a pane, described the way the policy reads it.
 *
 * Shared by the pass and by `swarm hibernate`, so the two can never disagree
 * about what a session is doing. Returns null when tmux itself is unreachable:
 * no facts, so nothing may be killed.
 */
async function collectHibernationCandidates(
  io: HibernationPassIo,
): Promise<HibernationCandidate[] | null> {
  let attachedByTmux: Map<string, number>;
  try {
    attachedByTmux = await io.tmuxSessions();
  } catch {
    return null;
  }

  // One tmux name held by two session ids is a parent running a subagent inside
  // its own pane. Killing it would take down a session the policy never picked.
  const sessionsPerTmux = new Map<string, number>();
  for (const tmux of resumeSessionCache.values()) {
    sessionsPerTmux.set(tmux, (sessionsPerTmux.get(tmux) ?? 0) + 1);
  }
  const now = io.now();
  const convCache = io.conversationIds();
  const candidates: HibernationCandidate[] = [];
  for (const [sessionId, tmux] of resumeSessionCache) {
    if (
      !managedHeartbeatSessions.has(sessionId) ||
      io.ownedPilot?.ownsThread(sessionId)
    )
      continue;
    const attached = attachedByTmux.get(tmux);
    if (attached === undefined) continue; // no live pane: nothing to park
    const convId = convCache[sessionId];
    candidates.push({
      sessionId,
      tmux,
      conversationId: convId,
      // With source restarts every 30 minutes, the in-memory status alone left
      // every idle session "status-unknown" and no pass could park one
      // (2026-10-09); the reaper reads the same fact.
      status: knownAgentStatus(sessionId),
      awakeIdleMs: io.awakeIdleMs(sessionId),
      statusDwellMs: now - (lastHeartbeatLogged.get(sessionId)?.since ?? now),
      attachedClients: attached,
      sharedPane: (sessionsPerTmux.get(tmux) ?? 1) > 1,
      subagentActiveAgoMs: io.subagentActiveAgoMs(sessionId),
      resumedAgoMs: now - (lastResumeAt.get(sessionId) ?? -Infinity),
      // The same delivery fact the refusal reads again in the instant before
      // the kill: one source, so the pick and the kill cannot disagree.
      messagesInFlight: io.deliveryActive(sessionId, convId),
    });
  }
  return candidates;
}

/**
 * Why this session must keep its pane, or null when it may be parked. The pure
 * rules first (hibernationBlockReason, free), then the gates that cost a stat,
 * a transcript tail, an index lookup or a Convex round trip.
 *
 * One function for both callers on purpose. `swarm hibernate` is an explicit
 * human gesture, which excuses the SIZE of the fleet as a reason to park — it
 * never excuses parking a session that is mid-turn, watched by a human, holding
 * a live subagent, or borrowing a parent's process, because those kill work the
 * person asking did not mean to kill.
 */
export async function hibernationRefusalReason(
  cand: HibernationCandidate,
  io: HibernationPassIo,
): Promise<string | null> {
  const blocked = hibernationBlockReason(cand);
  if (blocked) return blocked;
  if (io.promptOpen?.(cand.sessionId)) return "pending-question";

  const sidecarMtimeMs = await io.askSidecarMtimeMs(cand.sessionId);
  if (sidecarMtimeMs !== null) {
    const lastRealMs = await io.transcriptLastRealMs(cand.sessionId);
    if (askUserQuestionStillPending(sidecarMtimeMs, lastRealMs))
      return "pending-question";
  }
  if (!cand.conversationId) return "conversation-unknown";
  const lifecycle = await io.lifecycle(cand.conversationId, cand.sessionId);
  if (io.parkingRefusal) {
    const refusal = await io.parkingRefusal(
      cand.conversationId,
      cand.sessionId,
    );
    if (refusal) return refusal;
  }
  if (!lifecycle) return "lifecycle-unknown";
  if (lifecycle.hideStateKnown !== true || lifecycle.source !== "lifecycle")
    return "lifecycle-degraded";
  if (!lifecycle.status || !["active", "completed"].includes(lifecycle.status))
    return "lifecycle-unknown";
  if (
    lifecycle.inboxPinnedAt === undefined ||
    lifecycle.hasPendingMessages === undefined
  )
    return "lifecycle-degraded";
  if (lifecycle.inboxPinnedAt !== null) return "pinned";
  if (lifecycle.hasPendingMessages !== false) return "pending-messages";
  // A borrowed process means the pane belongs to a parent. Killing the tree
  // would kill the parent on the child's behalf.
  if (!(await io.canReapPidTree(cand.sessionId))) return "borrowed-process";
  // The delivery facts came from a snapshot taken before the gates above, and
  // each gate can wait seconds on a stat, a transcript tail and a Convex round
  // trip. A message that started delivering inside that window is already
  // marked delivered, so read the facts again in the instant before the kill.
  if (io.deliveryActive(cand.sessionId, cand.conversationId))
    return "in-flight-messages";
  return null;
}

/**
 * `swarm hibernate <session>`: park one named session now.
 *
 * The cap and the idle bar do not apply — a person named this session — but
 * every safety rule does, through the same function the pass uses.
 */
export async function hibernateSessionNow(
  sessionId: string,
  conversationId?: string,
  overrides: Partial<HibernationPassIo> = {},
): Promise<{ result?: string; error?: string }> {
  const io: HibernationPassIo = { ...productionHibernationIo, ...overrides };
  const candidates = await collectHibernationCandidates(io);
  if (candidates === null)
    return { error: "tmux is not answering, so nothing was parked" };
  const cand = candidates.find((c) => c.sessionId === sessionId);
  if (!cand)
    return reaperHost().hibernatedSessions().has(sessionId)
      ? { result: "already_parked" }
      : { result: "skipped_no-live-pane", error: "not parked: no-live-pane" };
  if (
    conversationId &&
    cand.conversationId &&
    conversationId !== cand.conversationId
  ) {
    return {
      result: "skipped_conversation-conflict",
      error: "not parked: conversation-conflict",
    };
  }
  cand.conversationId ??= conversationId;
  const refusal = await attemptHibernation(cand, io);
  return refusal
    ? { result: `skipped_${refusal}`, error: `not parked: ${refusal}` }
    : { result: "hibernated" };
}

// A Claude pane launched before the fleet store holds a credential of its own
// (a setup-token in its env, a profile store, or the keychain login), so it
// cannot follow a fleet switch and runs its own account out: on 2026-09-30
// eight such panes hit a limit on an account the fleet had already left. Each
// one is moved onto the store at a moment that costs it nothing: idle past the
// prompt cache's hour, under every gate hibernation uses, parked and resumed
// at once so it comes back on the store. A few per pass, until none are left.
const FLEET_MIGRATE_IDLE_MS = 60 * 60 * 1000;

const FLEET_MIGRATE_PER_PASS = 3;

export async function migrateLegacyPanesToFleet(
  io: HibernationPassIo = productionHibernationIo,
): Promise<number> {
  if (!fleetStoreLaunches() || !hasTmux()) return 0;
  const legacy = new Set(
    liveClaudeSessions()
      .filter((s) => s.account !== FLEET_GATE_ACCOUNT)
      .map((s) => s.id),
  );
  if (legacy.size === 0) return 0;
  const candidates = await collectHibernationCandidates(io);
  if (!candidates) return 0;
  const now = Date.now();
  const refusedRecently = pruneHibernationRefusals(hibernationRetryAt, now);
  const skips: string[] = [];
  const known = new Set(candidates.map((c) => c.tmux));
  for (const id of legacy) if (!known.has(id)) skips.push("no-candidate");
  // "Idle" here is the prompt cache's question: when did the session last
  // write a real message. The reaper's clock answers it (transcriptIdleMs);
  // a quiet CPU does not, and neither does an mtime something else touched.
  const turnAgo = new Map<string, number>();
  for (const c of candidates) {
    if (!legacy.has(c.tmux)) continue;
    const file = findSessionJsonlPath(c.sessionId);
    if (!file) continue;
    const mtimeMs = await fs.promises.stat(file).then(
      (st) => st.mtimeMs,
      () => undefined,
    );
    if (mtimeMs === undefined) continue;
    const tail = await readFileTailAsync(file).catch(() => "");
    turnAgo.set(
      c.sessionId,
      transcriptIdleMs({
        mtimeMs,
        lastRealTimestampMs: transcriptTailLastRealTimestamp(tail),
        now,
      }),
    );
  }
  const eligible = candidates.filter((c) => {
    if (!legacy.has(c.tmux)) return false;
    const ago = turnAgo.get(c.sessionId);
    const reason =
      ago === undefined
        ? "no-transcript"
        : ago < FLEET_MIGRATE_IDLE_MS
          ? "turn-within-1h"
          : refusedRecently.has(c.sessionId)
            ? "refused-recently"
            : hibernationBlockReason(c);
    if (reason) skips.push(reason);
    return !reason;
  });
  const picks = eligible
    .sort((a, b) => turnAgo.get(b.sessionId)! - turnAgo.get(a.sessionId)!)
    .slice(0, FLEET_MIGRATE_PER_PASS);
  reaperLog(
    `fleet migration pass: ${legacy.size} legacy pane(s), picked ${picks.length}, skipped: ${summarizeReapSkips(skips)}`,
    false,
  );
  let moved = 0;
  for (const cand of picks) {
    const refusal = await attemptHibernation(cand, io);
    if (refusal) {
      rememberHibernationRefusal(
        hibernationRetryAt,
        cand.sessionId,
        refusal,
        now,
      );
      reaperLog(
        `fleet migration: ${cand.sessionId.slice(0, 8)} refused: ${refusal}`,
        false,
      );
      continue;
    }
    hibernationRetryAt.delete(cand.sessionId);
    const resumed = await autoResumeSession(
      cand.sessionId,
      readTitleCache(),
      undefined,
      cand.conversationId,
      "claude",
    );
    if (resumed) moved++;
    reaperLog(
      `fleet migration: ${cand.sessionId.slice(0, 8)} ${resumed ? "restarted onto the fleet store" : "parked; it resumes on the store at its next message"}`,
      false,
    );
  }
  if (picks.length)
    log(
      `[CC-FLEET] moved ${moved}/${picks.length} idle legacy pane(s) onto the fleet store; ${legacy.size - moved} legacy left`,
    );
  return moved;
}

const hibernationRetryAt = new Map<string, HibernationRetry>();

// `io` overrides only the parts a test needs; everything else stays real, so
// the end-to-end test runs the actual tmux listing and the actual teardown.
export async function runHibernationPass(
  overrides: Partial<HibernationPassIo> = {},
  memoryOnly = false,
): Promise<number> {
  const io: HibernationPassIo = { ...productionHibernationIo, ...overrides };
  const policy = { ...io.policy() };
  if (memoryOnly) policy.maxLive = policy.idleMs = 0;
  const budget = await reaperHost().heartbeatSupervisor().memoryParkingBudget();
  if (budget && !policy.memory)
    policy.memory = await memoryParking.sampleParkingMemory(
      budget,
      memoryParking.parkingMemoryRoots(sessionProcessCache, io.ownedPilot),
      log,
    );
  if (!memoryParking.underPressure(policy.memory)) delete policy.memory;
  if (policy.memory) {
    io.parkingRefusal ??= memoryParking.interlock(
      reaperHost().syncServiceRef(),
      reaperHost().getAuthToken,
    );
    io.promptOpen ??= (id) => reaperHost().openPermissionDialogs().has(id);
  }
  // Both knobs off is the shipping default: no tmux call, no log line, nothing.
  if (policy.maxLive <= 0 && policy.idleMs <= 0 && !policy.memory) return 0;
  const ownedParked = policy.memory
    ? await memoryParking.parkOwnedUnderPressure(io.ownedPilot, policy.memory)
    : 0;
  if (!hasTmux()) return ownedParked;
  const candidates = await collectHibernationCandidates(io);
  if (candidates === null) return ownedParked; // tmux unreachable: no facts, so no kills
  if (candidates.length === 0) return ownedParked;

  return (
    ownedParked +
    (await runHibernationSelection(candidates, policy, hibernationRetryAt, {
      now: io.now,
      preview: (cand) => previewHibernation(cand, io),
      attempt: (cand) => attemptHibernation(cand, io),
      report: (message, skips) =>
        reaperLog(`${message}, skipped: ${summarizeReapSkips(skips)}`, false),
    }))
  );
}
