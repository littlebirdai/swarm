import type { SessionFileInfo } from "./daemon-commands/dependencies.js";
import * as fs from "fs";
import * as path from "path";
import { execFileAsync as _execFileAsync } from "./proc.js";
import { HIBERNATE_RESUME_GRACE_MS } from "./hibernation.js";
import { type ConversationLifecycle } from "./syncService.js";
import type { AgentStatus } from "@codecast/sessions/agentStatus";
import { defaultConfigDir } from "./config/configDir.js";
import { log } from "./daemon-log.js";
import { findSessionFile } from "./session-file-index.js";
import { type TranscriptTurnState } from "./transcript-turn-status.js";
import { reaperHost } from "./reaper-host.js";

const CONFIG_DIR = defaultConfigDir();

// ─── Orphan terminal reaper ────────────────────────────────────────────────
// The daemon keeps a warm tmux terminal per managed session and (deliberately)
// never auto-kills idle ones, so every conversation ever resumed leaves a
// cc-resume-* / cx-resume-* terminal behind, and every started one a
// cc-<agent>-<conv> pane. They accumulate without bound and, once re-adopted on
// a restart, re-float a stale "working" into the inbox.
//
// Two candidate classes, differing ONLY in the extra hide-state gate:
//   - cc-resume-* / cx-resume-*: a warm re-resume shell. Reaped on the idle
//     signals once it waits on nothing (reapPaneEligibility) — clicking the
//     session cold-resumes it, so nothing is lost.
//   - any other codecast-stamped pane (@codecast_session_id /
//     @codecast_conversation_id): the session's PRIMARY terminal. Reaped only
//     when its conversation is already out of the inbox — stashed, dismissed or
//     killed. A conversation VISIBLE in the inbox is never auto-reaped, however
//     long it has been idle, because the user is still holding it.
//
// This reaps a terminal ONLY when multiple independent ground-truth signals agree
// it is finished, and writes every kill to a dedicated reaper.log so the action is
// auditable. The signals (all must pass):
//   - no transcript activity for REAP_IDLE_MS (the newest real message; mtime only
//     as the fast path when it is itself old — an idle agent touches its file
//     hourly, see transcriptIdleMs) — long-quiet, which a genuine long-running
//     tool never is (real tools finish in minutes)
//   - the LIVE pane reads "idle" (classifyTmuxLiveState is a positive whitelist;
//     a spinner / "esc to interrupt" / any modal reads non-idle and is skipped)
//   - the transcript tail shows a COMPLETED turn (classifyTranscriptTail === idle;
//     a pending tool_use or an open AskUserQuestion reads "active" and is skipped)
//   - the pane is RE-checked in the instant before the kill (TOCTOU guard)
// A reaped session loses only its warm process — the full transcript is on disk,
// so it cold-resumes on click. The kill first removes the session from the
// heartbeat / pane-tracking sets so heartbeatHealthCheck can't reconstitute it.
// Same rule as LOG_FILE: a test that exercises a teardown must not append fake
// kills to the real audit log, which is the one place the machine records why a
// pane died.
const REAPER_LOG_FILE =
  process.env.NODE_ENV === "test"
    ? path.join(process.env.TMPDIR || "/tmp", "codecast-test-reaper.log")
    : path.join(CONFIG_DIR, "reaper.log");

const REAPER_LOG_MAX_BYTES = 1_000_000;

export const REAP_IDLE_MS = 5 * 60 * 60 * 1000; // 5h of no transcript activity

// The higher bar a DANGLING USER TURN must clear (measured from the last real
// message, never mtime). See danglingUserTurnIsReapable.
const REAP_DANGLING_TURN_IDLE_MS = 24 * 60 * 60 * 1000;

export const REAP_MAX_PER_PASS = 3; // gentle drain; first kills stay observable
export const REAP_EVERY_N_FLUSHES = 10; // ~5 min between passes (flush = 30s)

const REAP_TMUX_PREFIXES = ["cc-resume-", "cx-resume-"];

// Both codecast stamps + name in ONE tmux call, so identifying every candidate
// costs one exec per pass instead of one show-options per pane.
//
// The separator must be PRINTABLE. tmux rewrites control characters in format
// output to `_`, and it does so exactly when the caller is NOT inside tmux —
// which is the daemon, always (launchd). The tab this used to use came back as
// `_`, welding all three fields into one string: every row parsed as a pane
// named `cc-resume-abc_<sessionid>_<convid>`, which matches no live pane, so
// every kill silently missed and no stamped pane was ever identified. The name
// goes LAST because it is the only human-named field, so a stray separator in
// it re-joins instead of shifting the stamps.
export const REAP_FIELD_SEP = "|";

// Pane facts ride the same call: the foreground command and its pid, whether
// tmux holds the pane dead, clients, layout and the time of last OUTPUT
// (window_activity; session_activity only moves on client input and read 63
// minutes stale on a pane printing that second).
export const REAP_LIST_FORMAT = [
  "#{@codecast_session_id}",
  "#{@codecast_conversation_id}",
  "#{session_attached}",
  "#{window_activity}",
  "#{session_windows}",
  "#{window_panes}",
  "#{pane_pid}",
  "#{pane_dead}",
  "#{pane_current_command}",
  "#{session_name}",
].join(REAP_FIELD_SEP);

const REAP_FIELD_COUNT = 10;

export function reaperLog(message: string, mirror = true): void {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  try {
    // Nothing rotates this file, and the per-pass summary appends every ~5 min
    // forever — keep the tail, drop the oldest half once it gets large.
    if (fs.statSync(REAPER_LOG_FILE).size > REAPER_LOG_MAX_BYTES) {
      const kept = fs
        .readFileSync(REAPER_LOG_FILE, "utf8")
        .slice(-REAPER_LOG_MAX_BYTES / 2);
      fs.writeFileSync(REAPER_LOG_FILE, kept.slice(kept.indexOf("\n") + 1));
    }
  } catch {}
  try {
    fs.appendFileSync(REAPER_LOG_FILE, line);
  } catch {}
  // Mirror to daemon.log (and the server log feed) at warn — a kill is notable.
  // The per-pass summary passes mirror=false: it fires every ~5 min and would
  // swamp the feed, but belongs in reaper.log where the kills are.
  if (mirror) log(`[REAPER] ${message}`, "warn");
}

export type ReapCandidate = {
  tmux: string;
  /** From @codecast_session_id, when the pane carries it. */
  sessionId: string | null;
  /** From @codecast_conversation_id, when the pane carries it. */
  convId: string | null;
  /** "stamped" panes also need a hide state; both kinds keep a session that is waiting on something. */
  kind: "resume" | "stamped";
  /** What tmux reports about the pane itself; null when a field did not parse. */
  pane?: ReapPaneFacts | null;
};

export type ReapPaneFacts = {
  attached: number;
  /** Epoch ms of the pane's last output. */
  activityMs: number;
  windows: number;
  panes: number;
  pid: number;
  dead: boolean;
  command: string;
};

// One `tmux list-sessions` row: the two codecast stamps + name (see
// REAP_LIST_FORMAT). Returns null for a pane this daemon has no business
// touching — neither a resume shell nor codecast-stamped. Unset user options
// expand to the empty string; a tmux too old to expand `#{@opt}` hands the
// placeholder back verbatim, or emits the bare name with no separators at all.
// Both read as "no stamps", so a pane goes uncollected rather than misidentified.
export function parseReapCandidateRow(row: string): ReapCandidate | null {
  const parts = row.split(REAP_FIELD_SEP);
  // Fewer fields than the format emits means the separators never survived:
  // take the whole row as the name and treat it as unstamped.
  const [name, sessionId, convId] =
    parts.length < REAP_FIELD_COUNT
      ? [row, "", ""]
      : [
          parts.slice(REAP_FIELD_COUNT - 1).join(REAP_FIELD_SEP),
          parts[0],
          parts[1],
        ];
  const pane =
    parts.length < REAP_FIELD_COUNT
      ? null
      : parseReapPaneFacts(parts.slice(2, REAP_FIELD_COUNT - 1));
  const tmux = (name ?? "").trim();
  if (!tmux) return null;
  const unexpanded = (v: string) => v.includes("#{");
  const stampedSession = (sessionId ?? "").trim();
  const stampedConv = (convId ?? "").trim();
  const stampedSessionId =
    stampedSession && !unexpanded(stampedSession) ? stampedSession : null;
  const stampedConvId =
    stampedConv && !unexpanded(stampedConv) ? stampedConv : null;
  if (REAP_TMUX_PREFIXES.some((p) => tmux.startsWith(p))) {
    return {
      tmux,
      sessionId: stampedSessionId,
      convId: stampedConvId,
      kind: "resume",
      pane,
    };
  }
  if (stampedSessionId || stampedConvId) {
    return {
      tmux,
      sessionId: stampedSessionId,
      convId: stampedConvId,
      kind: "stamped",
      pane,
    };
  }
  return null;
}

function parseReapPaneFacts(f: string[]): ReapPaneFacts | null {
  const [attached, activity, windows, panes, pid, dead] = f
    .slice(0, 6)
    .map((v) => (/^\d+$/.test(v.trim()) ? Number(v) : NaN));
  const command = (f[6] ?? "").trim();
  if (
    [attached, activity, windows, panes, pid, dead].some(Number.isNaN) ||
    !command ||
    command.includes("#{")
  )
    return null;
  return {
    attached,
    activityMs: activity * 1000,
    windows,
    panes,
    pid,
    dead: dead === 1,
    command,
  };
}

// Login shells tmux reports as the foreground command once an agent exits.
export const EXITED_AGENT_SHELLS = new Set([
  "bash",
  "zsh",
  "sh",
  "fish",
  "dash",
  "ksh",
  "tcsh",
  "csh",
]);

// A dead pane must print nothing for this long before it goes: long enough to
// outlast any resume the daemon starts in it, short enough that a night of
// finished agents does not pile up (250 of them held a load average of 245 on
// 2026-09-17).
export const DEAD_PANE_QUIET_MS = 30 * 60 * 1000;

// Killing a pane that runs nothing costs no agent anything, so this cap is
// about pacing the log, not caution.
export const DEAD_PANE_MAX_PER_PASS = 20;

/**
 * Has the agent in this pane exited? Structural, from tmux alone: the pane is
 * dead, or its foreground program is a bare login shell. Transcript age cannot
 * answer this. A live agent idle at its prompt has an old transcript too, and
 * reading one as the other killed a scheduled run mid delivery (2026-09-17).
 */
export function paneAgentExited(p: ReapPaneFacts): boolean {
  return p.dead || EXITED_AGENT_SHELLS.has(p.command.replace(/^-/, ""));
}

/**
 * Why a pane whose agent exited must stay, or null when it may go. The kill
 * takes the whole tmux session, so it must be one pane nobody is attached to;
 * the shell must run nothing (a script the human started keeps it); no resume
 * or delivery may be headed for it; and it must have printed nothing for
 * DEAD_PANE_QUIET_MS. `children` is null when the process table could not be
 * read, which blocks: a failed read answers nothing.
 */
export function deadPaneReapBlock(
  p: ReapPaneFacts,
  facts: { now: number; children: number | null; deliveryActive: boolean },
): string | null {
  if (p.windows !== 1 || p.panes !== 1) return "multi-pane";
  if (p.attached > 0) return "attached";
  if (facts.children === null) return "children-unknown";
  if (facts.children > 0) return "shell-busy";
  if (facts.deliveryActive) return "delivery-active";
  if (facts.now - p.activityMs < DEAD_PANE_QUIET_MS) return "dead-recent";
  return null;
}

/** Child processes of a pane's shell, or null when `pgrep` could not answer. */
export async function paneChildCount(pid: number): Promise<number | null> {
  try {
    const { stdout } = await _execFileAsync("pgrep", ["-P", String(pid)], {
      timeout: 4000,
    });
    return String(stdout)
      .split("\n")
      .filter((l) => l.trim()).length;
  } catch (err) {
    // pgrep exits 1 when it matched nothing: that is an answer, zero.
    return (err as { code?: unknown })?.code === 1 ? 0 : null;
  }
}

// Whether an idle pane may be reaped. A stamped (primary-terminal) pane's
// conversation must also be hidden: killed, stashed and dismissed all mean the
// user has taken the card out of their inbox; anything still visible there is
// off limits regardless of idle time, and a PINNED card is visible even when
// killed (see shouldShowInInbox). Unknown lifecycle fails CLOSED — the opposite
// of the resurrection gate, because here the cautious move is to leave the
// agent running.
export type StampedPaneReapFacts = {
  /** The daemon's last sent status: "waiting" = open background work, "dormant" = a machine wakes it. */
  agentStatus?: AgentStatus;
  /** The last settle found background tasks still running (hasOpenBackgroundWork). */
  openBackgroundWork: boolean;
  /** Undelivered messages are queued for the conversation. */
  pendingMessages: boolean;
  /** A resume or a delivery is landing in the pane right now. */
  deliveryActive: boolean;
  /** A subagent of this session is still writing its own transcript. */
  subagentsLive: boolean;
  /** Hibernation or a send holds the tmux target. */
  targetLocked: boolean;
  /** Since the session was last resumed; a fresh resume has produced nothing to judge yet. */
  resumedAgoMs: number;
};

// Out of the inbox is necessary, not sufficient, and a resume pane has no inbox
// gate at all. A session of either kind that is WAITING on something keeps its
// process, because the wait lives inside it:
// open background work (a Monitor or a background task dies with the agent),
// a declared machine wake, queued messages nobody has delivered, a delivery
// landing this instant, a live subagent, a tmux target another path holds, or
// a resume still settling. The same facts hibernation refuses on, read from
// the same sources, so the two teardowns cannot disagree about what "waiting"
// means. A resumed session waiting 5h on a background build is idle to every
// signal above this gate, so skipping it for resume panes killed the build
// (2026-09-29, twice in one day).
export function reapPaneEligibility(
  kind: ReapCandidate["kind"],
  lifecycle: ConversationLifecycle | null | undefined,
  facts?: StampedPaneReapFacts,
): { eligible: boolean; reason: string | null } {
  if (kind === "stamped") {
    const hide = stampedPaneHideReason(lifecycle);
    if (hide) return { eligible: false, reason: hide };
  }
  if (!facts) return { eligible: true, reason: null };
  if (facts.agentStatus === "waiting" || facts.openBackgroundWork)
    return { eligible: false, reason: "open-background-work" };
  if (facts.agentStatus === "dormant")
    return { eligible: false, reason: "dormant" };
  if (facts.pendingMessages)
    return { eligible: false, reason: "pending-messages" };
  if (facts.deliveryActive)
    return { eligible: false, reason: "delivery-active" };
  if (facts.subagentsLive) return { eligible: false, reason: "live-subagents" };
  if (facts.targetLocked)
    return { eligible: false, reason: "in-flight-messages" };
  if (facts.resumedAgoMs < HIBERNATE_RESUME_GRACE_MS)
    return { eligible: false, reason: "recently-resumed" };
  return { eligible: true, reason: null };
}

function stampedPaneHideReason(
  lifecycle: ConversationLifecycle | null | undefined,
): string | null {
  // "Absent hide fields" is NOT "not hidden". The status-only fallback carries no
  // hide state at all, and reading its silence as "inbox-visible" would put a lie
  // in the audit log (killed conversations reported as visible-and-skipped) while
  // the stamped reaper silently no-ops against an undeployed backend. Demand that
  // the state was actually fetched.
  if (!lifecycle || !lifecycle.hideStateKnown) return "hide-state-unknown";
  if (lifecycle.inboxPinnedAt) return "pinned";
  const hidden = !!(
    lifecycle.inboxKilledAt ||
    lifecycle.inboxStashedAt ||
    lifecycle.inboxDismissedAt
  );
  return hidden ? null : "inbox-visible";
}

/**
 * Rescues the ONE case where `transcript=active` blocks a reap forever.
 *
 * classifyTranscriptTail reads a trailing user turn as "active" — it is the
 * agent's move — with no staleness dimension. When an agent dies or wedges
 * mid-turn, the transcript is frozen with the user's unanswered prompt last, so
 * the tail reads "active" for all eternity and the pane is permanently
 * un-reapable. That is the unbounded accumulator: 25 of this machine's 267 idle
 * Claude transcripts (~9%) are stuck exactly this way, some 682h old.
 *
 * A dead agent is not mid-turn. So a DANGLING user turn reaps once every
 * independent signal agrees it is abandoned: the live pane already reads idle
 * (guaranteed by reapBlockReason's ordering, passed explicitly so this decision
 * is complete on its own), and the last real message is older than the raised
 * REAP_DANGLING_TURN_IDLE_MS bar — measured from the MESSAGE timestamp, because
 * mtime lies (see transcriptTailLastRealTimestamp).
 *
 * A pending tool_use still blocks at any age: that is real in-flight work. No
 * timestamp → no honest clock → keep blocking. The fix lives here rather than in
 * classifyTranscriptTail because the status-reconcile path depends on the
 * classifier's current semantics.
 *
 * A PENDING AskUserQuestion looks EXACTLY like a dangling user turn and must be
 * excluded separately. Claude Code buffers the AUQ tool_use out of the JSONL
 * until it is answered (see extractPendingToolUseFromTail), so while a question
 * waits, the newest message physically in the transcript is the previous,
 * already-resolved tool_result — a `user` turn. lastRealRole cannot see the
 * question, and the pane classifier's modal detection is regex on footer copy,
 * one release away from letting a live question-blocked session be killed. So we
 * consult the ask-input sidecar directly — see askUserQuestionStillPending.
 */
export function danglingUserTurnIsReapable(input: {
  turn: TranscriptTurnState;
  lastRealRole: "user" | "assistant" | null;
  lastRealTimestampMs: number | null;
  /** mtime of ~/.codecast/ask-input/<session>.json, or null when absent. */
  askSidecarMtimeMs: number | null;
  paneIdle: boolean;
  now: number;
}): boolean {
  if (input.turn !== "active") return false;
  if (input.lastRealRole !== "user") return false;
  if (!input.paneIdle) return false;
  if (input.lastRealTimestampMs === null) return false;
  if (
    askUserQuestionStillPending(
      input.askSidecarMtimeMs,
      input.lastRealTimestampMs,
    )
  )
    return false;
  return input.now - input.lastRealTimestampMs >= REAP_DANGLING_TURN_IDLE_MS;
}

/**
 * Whether an AskUserQuestion is still waiting on the user, judged by ORDERING
 * rather than existence.
 *
 * The sidecar is written when the question is asked and is NEVER deleted —
 * readAskUserQuestionInput copes via a 5-minute mtime window, and this machine
 * has 123 of them going back to June. So "a sidecar exists" is nearly meaningless
 * (it blocked 5 of 23 stuck panes here, 3 of whose questions were answered weeks
 * ago) and gets monotonically worse as sessions accumulate one each — it would
 * quietly retire this escape hatch altogether.
 *
 * Ordering is the honest signal: answering a question flushes the buffered turn
 * AND appends the user's answer, so the transcript gains a message NEWER than the
 * sidecar. A sidecar newer than the last real message therefore means the
 * question was asked and nothing has happened since — still pending. On the same
 * 23 panes this correctly protects exactly 2, both genuinely abandoned mid-question.
 *
 * KNOWN INERT SHAPES — strictly better than the pane regex alone, but not total:
 *   - a stale sidecar from an ANSWERED earlier question masks a LATER pending one
 *     whose own write never happened: codecast-status.sh skips the write when the
 *     tool_input carries an empty `questions` array (statusHook.ts), and the hook
 *     can also lose it to its own timeout. The mask reads as "pending" — the SAFE
 *     direction (we decline to reap), so it costs a leaked pane, not a killed
 *     question.
 *   - a session running WITHOUT the codecast status hook writes no sidecar at all,
 *     so it has no protection here beyond the pane classifier.
 * Closing either needs a signal the agent emits unconditionally while blocked;
 * the sidecar is the best one that exists today.
 */
export function askUserQuestionStillPending(
  sidecarMtimeMs: number | null,
  lastRealTimestampMs: number | null,
): boolean {
  if (sidecarMtimeMs === null) return false;
  if (lastRealTimestampMs === null) return true; // can't order them → assume pending
  return sidecarMtimeMs > lastRealTimestampMs;
}

// Collapse a skip reason into a stable bucket for the per-pass summary — the raw
// reasons embed the exact idle age ("active-37min"), which would give every pane
// its own tally line.
export function reapSkipBucket(reason: string): string {
  return reason.startsWith("active-") ? "active" : reason;
}

// "pane=busy×3, no-transcript×8" — commonest first, so the reason the reaper is
// doing nothing is the first thing on the line.
export function summarizeReapSkips(reasons: string[]): string {
  if (reasons.length === 0) return "none";
  const counts = new Map<string, number>();
  for (const r of reasons) {
    const bucket = reapSkipBucket(r);
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([bucket, n]) => `${bucket}×${n}`)
    .join(", ");
}

// Resolve the full session id for a cc-resume-* terminal. The tmux name carries
// only an 8-char prefix, so prefer the authoritative @codecast_session_id option,
// then fall back to globbing the transcript by that prefix. Returns null when the
// session can't be identified — in which case it is NEVER killed.
export async function resolveReapSessionId(
  tmux: string,
): Promise<string | null> {
  const opt = await reaperHost().getTmuxSessionOption(
    tmux,
    "@codecast_session_id",
  );
  if (opt && opt.trim()) return opt.trim();
  const prefix = REAP_TMUX_PREFIXES.reduce(
    (s, p) => (s.startsWith(p) ? s.slice(p.length) : s),
    tmux,
  );
  if (!prefix || prefix.length < 8) return null;
  const claudeDir = path.join(process.env.HOME || "", ".claude", "projects");
  try {
    for (const dir of await fs.promises.readdir(claudeDir, {
      withFileTypes: true,
    })) {
      if (!dir.isDirectory()) continue;
      const found = (
        await fs.promises.readdir(path.join(claudeDir, dir.name))
      ).find((f) => f.startsWith(prefix) && f.endsWith(".jsonl"));
      if (found) return found.replace(/\.jsonl$/, "");
    }
  } catch {}
  return null;
}

// findSessionFile walks every ~/.claude/projects dir with sync readdir (~4.5ms on
// a miss) and the reaper now calls it per candidate per pass. Cache the resolved
// transcript across passes, revalidated with a single statSync; a moved/deleted
// file falls back to the full walk. Reaper-local on purpose — findSessionFile has
// many other callers whose freshness assumptions we're not touching.
const reapTranscriptCache = new Map<string, SessionFileInfo>();

// Misses need caching more than hits do: "no-transcript" is the DOMINANT skip
// bucket, and each one paid the full walk every pass forever. TTL'd rather than
// permanent so a transcript that shows up later (a resume materializing one) is
// still found within half an hour.
const reapTranscriptMisses = new Map<string, number>();

const REAP_TRANSCRIPT_MISS_TTL_MS = 30 * 60 * 1000;

export function findReapTranscript(
  sessionId: string,
  now: number = Date.now(),
): SessionFileInfo | null {
  const cached = reapTranscriptCache.get(sessionId);
  if (cached) {
    try {
      fs.statSync(cached.path);
      return cached;
    } catch {
      reapTranscriptCache.delete(sessionId);
    }
  }
  const missedAt = reapTranscriptMisses.get(sessionId);
  if (missedAt !== undefined && now - missedAt < REAP_TRANSCRIPT_MISS_TTL_MS)
    return null;
  // staleOk: a missed transcript just defers reap classification to a later
  // pass (and this path already TTLs its misses for half an hour).
  const found = findSessionFile(sessionId, { staleOk: true });
  if (found) {
    reapTranscriptCache.set(sessionId, found);
    reapTranscriptMisses.delete(sessionId);
  } else {
    reapTranscriptMisses.set(sessionId, now);
  }
  return found;
}
