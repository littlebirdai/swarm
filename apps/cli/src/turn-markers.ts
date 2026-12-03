import {
  ACTIVE_AGENT_STATUSES,
  DECLARED_VERDICT_STATUSES,
} from "@codecast/sessions/agentStatus";
import type { HeartbeatLogEntry } from "@codecast/edge-supervisor";
import { type InvalidateSyncOptions } from "./invalidateSync.js";
import type { AgentStatus } from "@codecast/sessions/agentStatus";
import { turnStartedAt } from "./transcript-turn-status.js";

// Coalesce a streaming agent's rapid JSONL appends into fewer, fatter addMessages
// batches. Each batch is a server mutation that reads+patches the conversation
// hot-doc and schedules side-effects, so cutting batch count is the cheapest way to
// relieve a saturated backend when many sessions sync at once. 300ms keeps the web
// view feeling near-live; maxWait flushes a session that never pauses.
export const MESSAGE_SYNC_DEBOUNCE: InvalidateSyncOptions = {
  debounceMs: 300,
  maxWaitMs: 2_000,
};

export const lastWorkingStatusSent = new Map<string, number>();

export const WORKING_STATUS_THROTTLE_MS = 10_000;

export const lastSentAgentStatus = new Map<string, AgentStatus>();

export const lastAgentStatusSentAt = new Map<string, number>();

// Advance a session's turn-start mark, monotonic. Timestamps come from the
// transcript (the user turn's own clock), so a lagging sync can never spend a
// stamp that was written later in real time.
export function markTurnStarted(sessionId: string, ts: number): void {
  if (ts > (turnStartedAt.get(sessionId) ?? 0))
    turnStartedAt.set(sessionId, ts);
  // The previous turn's completion stamp names a turn that is over; this turn
  // mints its own at its Stop.
  turnCompletedAtBySession.delete(sessionId);
}

// When the lead turn behind each session's CURRENT settle ended (ms). Stamped
// by the Stop hook, dropped by the next turn start, so the value always names
// the turn the current status belongs to.
export const turnCompletedAtBySession = new Map<string, number>();

export function markTurnCompleted(sessionId: string, ts: number): void {
  turnCompletedAtBySession.set(sessionId, ts);
}

export function turnCompletedAtFor(sessionId: string): number | undefined {
  return turnCompletedAtBySession.get(sessionId);
}

// When this session's newest turn started, or null if none is on record. The
// /hook/status route feeds this mark (publishHookStatus → sendAgentStatus →
// statusFlipStartsTurn), as does the transcript sync, so it already IS "the
// hook reported a new working turn" — verifyTmuxSubmitAfterPaste reads it
// rather than keeping a second copy of the same fact (ct-49539).
export function turnStartedAtFor(sessionId: string): number | null {
  return turnStartedAt.get(sessionId) ?? null;
}

// The newest turn-starting message in a synced batch: a user turn that is not a
// tool_result reply (those ride INSIDE a turn — a permissioned tool finishing,
// an AskUserQuestion answer). Meta/system entries never reach ParsedMessage.
export function latestTurnStartTs(
  messages: Array<{ role: string; timestamp: number; toolResults?: unknown[] }>,
): number | null {
  let latest: number | null = null;
  for (const m of messages) {
    if (m.role !== "user") continue;
    if (m.toolResults && m.toolResults.length > 0) continue;
    if (
      typeof m.timestamp === "number" &&
      (latest === null || m.timestamp > latest)
    )
      latest = m.timestamp;
  }
  return latest;
}

// Whether a status transition is evidence of a NEW turn. Settled → active
// counts — except off a declared "dormant"/"done", where hook activity is
// routinely self-generated (a workflow subagent's tool calls, a Stop-hook
// continuation) and the genuine wake announces itself as a delivered user
// turn (markTurnStarted) anyway.
export function statusFlipStartsTurn(
  prevStatus: AgentStatus | undefined,
  status: AgentStatus,
): boolean {
  if (!ACTIVE_AGENT_STATUSES.has(status)) return false;
  if (prevStatus && ACTIVE_AGENT_STATUSES.has(prevStatus)) return false;
  if (prevStatus && DECLARED_VERDICT_STATUSES.has(prevStatus)) return false;
  return true;
}

export const lastHeartbeatLogged = new Map<string, HeartbeatLogEntry>();
