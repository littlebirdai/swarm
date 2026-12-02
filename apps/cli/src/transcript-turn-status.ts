import { isLocalCommandLine } from "@codecast/agent-clients/apiErrorBanner";
import { readThreadStateStamp } from "./threadStateStamp.js";
import {
  DECLARED_VERDICT_STATUSES,
  type AgentStatus,
} from "@codecast/sessions/agentStatus";
import type { SessionFileInfo } from "./daemon-commands/dependencies.js";
import type { AgentClientId } from "@codecast/agent-clients/agentClients";
import {
  classifyOpencodeTranscriptTail,
  classifyPiTranscriptTail,
  classifyGrokTranscriptTail,
  classifyMuseTranscriptTail,
  classifyCursorTranscriptTail,
} from "./workers/ingestMetadata.js";
import { classifyAntigravityTranscriptTail } from "./antigravityTranscript.js";
import * as fs from "fs";
import { findSessionFile } from "./session-file-index.js";
import {
  verifiedOpenTasks,
  pendingOpenTaskReports,
  toOpenTaskReports,
} from "./open-task-verification.js";

// When each session's CURRENT turn began. A `cast state --status dormant|done`
// stamp counts as a settle verdict only if written after this, so a declaration
// never outlives the turn that made it (see declaredSettleVerdict). Empty after
// a daemon boot, where the boot time stands in: a stamp older than the daemon
// has an unknown turn and is NOT trusted — needs-input is the safe side.
//
// A turn starts when INPUT is delivered to the agent — a typed prompt, an
// injected message, or a harness wake (task notification), all of which land in
// the transcript as a user turn and move the mark via markTurnStarted. A status
// flip is only a fallback signal (statusFlipStartsTurn): activity hooks also
// fire for work the session generates itself — a workflow subagent's tool
// calls, a Stop-hook continuation — and a flip off a declared "dormant"/"done"
// used to spend the declaration seconds after it was made (jx71a1g,
// 2026-08-20: the agent declared dormant, a workflow subagent's hook flipped
// the status to working 2s later, and the next settle read the stamp as an
// older turn's and filed the parked session under needs-input).
export const turnStartedAt = new Map<string, number>();

export const DAEMON_BOOTED_AT = Date.now();

// Recognizes the synthetic control message Claude Code appends when the user
// interrupts a turn (ESC / Ctrl-C): "[Request interrupted ...]" or
// "[Request cancelled ...]". It is NOT a fresh prompt — the agent was stopped
// and is now parked at the prompt waiting on the user. Mirrors the web's
// isInterruptControlMessage and the server's isInterruptMsg so all three layers
// agree that an interrupt is not "the agent's move."
export function isInterruptControlMessage(
  text: string | null | undefined,
): boolean {
  const t = text?.trim();
  if (!t) return false;
  return (
    t.startsWith("[Request interrupted") || t.startsWith("[Request cancelled")
  );
}

// Leading surface text of a JSONL message's `content`, which is either a raw
// string or an array of content blocks (text / tool_use / tool_result …).
// Returns the first text block's text (or the string itself); "" when there is
// no surface text. Enough to recognize the interrupt control message above.
function jsonlMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (
        block &&
        typeof block === "object" &&
        (block as { type?: string }).type === "text"
      ) {
        return String((block as { text?: unknown }).text ?? "");
      }
    }
  }
  return "";
}

// Turn-completion state derived from a Claude JSONL transcript tail. This is the
// universal ground truth for "is the agent mid-turn or done" -- every session
// writes a transcript, unlike a tmux pane (a bare-terminal session has none).
export type TranscriptTurnState =
  | "idle" // last real message is an assistant turn that ended (end_turn etc.)
  | "active" // mid-turn: a pending tool_use, or a user/tool_result awaiting reply
  | "unknown"; // streaming/partial/no parseable real message -> defer, never guess

// Classifies the most recent *real* message in a JSONL tail. `system`/meta lines
// (and any partially-written final line that won't parse) are skipped so we land
// on the last genuine user/assistant turn. The signal is structural:
//   - assistant + stop_reason end_turn/stop_sequence/max_tokens -> turn ended (idle)
//   - assistant + stop_reason tool_use                          -> mid-turn (active)
//   - user (fresh prompt or tool_result)                        -> agent's move (active)
//   - assistant with no/streaming stop_reason, or nothing real  -> unknown (defer)
// AskUserQuestion-blocked sessions read as `active` (their last assistant turn is a
// pending tool_use), so they are never mistaken for idle; the open-poll/needs-input
// path owns that case.
// `skipLocalCommands` passes over slash commands run at the prompt (/model,
// /exit), which start no turn: the turn claims ask whether the last TURN ended.
export function classifyTranscriptTail(
  tailContent: string,
  opts: { skipLocalCommands?: boolean } = {},
): TranscriptTurnState {
  const lines = tailContent.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let d: {
      type?: string;
      message?: {
        role?: string;
        stop_reason?: string | null;
        content?: unknown;
      };
    };
    try {
      d = JSON.parse(line);
    } catch {
      continue; // partial/corrupt line (e.g. mid-write tail) -> skip
    }
    const role =
      d.message?.role ??
      (d.type === "user" || d.type === "assistant" ? d.type : undefined);
    if (role === "assistant") {
      const sr = d.message?.stop_reason;
      if (sr === "tool_use") return "active";
      if (sr === "end_turn" || sr === "stop_sequence" || sr === "max_tokens")
        return "idle";
      return "unknown"; // streaming / unrecognized stop_reason -> defer
    }
    if (role === "user") {
      // A [Request interrupted]/[Request cancelled] control message is not a fresh
      // prompt: the user stopped the agent mid-turn and it is now parked at the
      // prompt. Reading it as "active" (the agent's move) is exactly what kept
      // bare-terminal interrupted sessions latched in "working" — the reconcile
      // heartbeat re-derived "active" every cycle, so reconciledStatus flipped a
      // freshly-idle session back to working forever, and the server never saw an
      // idle status to route into needs-input. An interrupt is turn-ended (idle),
      // mirroring Codex's task_aborted. (tmux sessions self-heal via the pane
      // reconcile; bare-terminal ones have only this transcript signal.)
      const text = jsonlMessageText(d.message?.content);
      if (opts.skipLocalCommands && isLocalCommandLine(text.trimStart()))
        continue;
      if (isInterruptControlMessage(text)) return "idle";
      return "active";
    }
    // system/meta entry -> keep scanning for the last real message
  }
  return "unknown";
}

export type SettleVerdict = "idle" | "waiting" | "dormant" | "done";

// The agent's own answer to "who acts next", if it gave one THIS turn: the
// `cast state --status dormant|done` stamp, trusted only when written after
// the turn began (turnStartedAt; the daemon's boot when the turn predates it —
// an older stamp has an unknown turn and is not trusted). Any client — the
// stamp is a plain file `cast state` writes on this machine, so Codex and the
// rest declare exactly like Claude.
export function declaredSettleVerdict(
  sessionId: string,
  now: number = Date.now(),
  turnStart: number | undefined = turnStartedAt.get(sessionId),
  stamp = readThreadStateStamp(sessionId),
): "dormant" | "done" | null {
  if (!stamp?.status || !DECLARED_VERDICT_STATUSES.has(stamp.status))
    return null;
  const since = turnStart ?? DAEMON_BOOTED_AT;
  if (stamp.at < since || stamp.at > now + 60_000) return null;
  return stamp.status as "dormant" | "done";
}

// The status a finished turn should settle into. In trust order: the agent's
// declaration ("dormant" / "done", see declaredSettleVerdict); "waiting" when
// the transcript shows open background work (the harness will re-invoke the
// agent — Claude transcripts only, other clients don't surface background
// tasks in a scannable form); plain "idle" otherwise. An interrupted turn
// always settles idle: the user took control (ESC), so the ball is theirs even
// if an open task (e.g. a dev server) is still running or a stamp was written.
//
// `transcript` is the session's file when the caller already knows it (a Stop
// hook's transcript_path, the ingest pass's own file), or null for a client
// with no Claude transcript to read. Left out, it comes from the session file
// index with staleOk: the settle runs on every hook idle, every transcript
// driven turn end and every pane reconcile, and the default tier's per miss
// probe stats every project dir on the loop for each fileless session (6 to
// 9s freezes, 2026-09-02). A transcript younger than the index reaches the
// next reconcile; the verdict only degrades to "idle" until then.
// `knownTail` is the transcript tail a caller already read off the loop (the
// hook's idle hop); undefined reads it here, null means the read failed.
export function resolveTurnEndStatus(
  sessionId: string,
  transcript?: SessionFileInfo | null,
  knownTail?: string | null,
): SettleVerdict {
  const file =
    transcript === undefined
      ? findSessionFile(sessionId, { staleOk: true })
      : transcript;
  const claude = !!file && file.agentType === "claude";
  let tail: string | null = null;
  if (claude) {
    if (knownTail !== undefined) tail = knownTail;
    else
      try {
        tail = readFileTailSync(file!.path);
      } catch {}
  }
  // Turn start for the stamp fence: the in-memory mark while the daemon has
  // one, else the transcript's own last delivered input (restart-proof — see
  // transcriptTailTurnStartTs). declaredSettleVerdict still falls back to the
  // boot time when neither exists: needs-input stays the safe side.
  const turnStart =
    turnStartedAt.get(sessionId) ??
    (tail !== null
      ? (transcriptTailTurnStartTs(tail, sessionId) ?? undefined)
      : undefined);
  const declared = declaredSettleVerdict(sessionId, Date.now(), turnStart);
  const openTasks = claude ? verifiedOpenTasks(file!.path, sessionId) : [];
  // Every settle publishes what it checked — an empty list included, so the
  // server's open_tasks never outlives the tasks. Picked up by the very next
  // sendAgentStatus for this session (callers send the verdict inline).
  if (claude)
    pendingOpenTaskReports.set(sessionId, toOpenTaskReports(openTasks));
  const openWork = openTasks.length > 0;
  if (!declared && !openWork) return "idle";
  if (tail !== null && transcriptTailEndsInterrupted(tail)) return "idle";
  return declared ?? "waiting";
}

// The newest turn-STARTING user message in a Claude JSONL tail: a user turn
// that is not a tool_result reply (those ride inside a turn), scoped to
// `currentSessionId` when given (a resumed file replays prior runs' history
// verbatim). The raw-line twin of latestTurnStartTs, for callers that hold a
// file tail rather than a parsed batch. Null when the window holds none.
//
// This is what lets declaredSettleVerdict survive a daemon restart: the
// in-memory turn mark dies with the process, and the old DAEMON_BOOTED_AT
// stand-in read every pre-boot `cast state dormant|done` stamp as untrusted —
// so a restart's boot reconcile republished "idle" over every parked session's
// declared verdict (17 live sessions demoted in one restart, 2026-08-31). The
// transcript is the durable record of delivered input; a stamp newer than the
// last user turn is the CURRENT turn's declaration, whatever the daemon's age.
//
// A long turn (large tool output, an image) pushes its own start out of the
// window. Then the turn began before every line the window holds, so the
// window's oldest timestamp is a safe stand-in: a stamp at or after it was
// written inside the current turn, and an older stamp stays untrusted. Without
// this a restart demoted a turn's declared `done` to idle once the turn ran
// past 64 KB (2026-11-13, a 1.7 MB turn).
export function transcriptTailTurnStartTs(
  tailContent: string,
  currentSessionId?: string,
): number | null {
  let latest: number | null = null;
  let oldest: number | null = null;
  for (const rawLine of tailContent.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    let d: {
      type?: string;
      sessionId?: string;
      timestamp?: string;
      message?: { role?: string; content?: unknown };
    };
    try {
      d = JSON.parse(line);
    } catch {
      continue; // partial/corrupt line (mid-write tail, or the cut first line) -> skip
    }
    if (currentSessionId && d.sessionId && d.sessionId !== currentSessionId)
      continue;
    const ts = d.timestamp ? Date.parse(d.timestamp) : NaN;
    if (isNaN(ts)) continue;
    if (oldest === null || ts < oldest) oldest = ts;
    if (d.type !== "user" || d.message?.role !== "user") continue;
    const content = d.message?.content;
    if (
      Array.isArray(content) &&
      content.some((b) => (b as { type?: string })?.type === "tool_result")
    )
      continue;
    if (latest === null || ts > latest) latest = ts;
  }
  return latest ?? oldest;
}

// True when the newest real message in a Claude JSONL tail is the synthetic
// "[Request interrupted ...]" control message — the user stopped the turn.
// Mirrors classifyTranscriptTail's line-scanning (which deliberately maps an
// interrupt to the same "idle" as a normal turn end, so it can't be used to
// tell the two apart).
export function transcriptTailEndsInterrupted(tailContent: string): boolean {
  const lines = tailContent.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let d: { type?: string; message?: { role?: string; content?: unknown } };
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    const role =
      d.message?.role ??
      (d.type === "user" || d.type === "assistant" ? d.type : undefined);
    if (role === "user") {
      const text = jsonlMessageText(d.message?.content);
      // A slash command run after the interrupt (/model, /exit) starts no
      // turn: the interrupt is still the last word.
      if (isLocalCommandLine(text.trimStart())) continue;
      return isInterruptControlMessage(text);
    }
    if (role === "assistant") return false;
  }
  return false;
}

// Codex's rollout JSONL marks turn boundaries with `event_msg` records instead of
// a per-message stop_reason. A turn ends with `task_complete` (and `turn_aborted`/
// `task_aborted` for interrupted ones); a turn is in flight after `task_started`
// or a fresh `user_message`. Everything else (`agent_message`, `token_count`,
// `response_item` deltas) is intra-turn noise we scan past. We read the tail back
// to front and decide on the first boundary event, mirroring classifyTranscriptTail
// so reconciledStatus can treat both agent types identically.
export function classifyCodexTranscriptTail(
  tailContent: string,
): TranscriptTurnState {
  const lines = tailContent.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let d: { type?: string; payload?: { type?: string } };
    try {
      d = JSON.parse(line);
    } catch {
      continue; // partial/corrupt line (mid-write tail) -> skip
    }
    if (d.type !== "event_msg") continue;
    const t = d.payload?.type;
    if (
      t === "task_complete" ||
      t === "turn_complete" ||
      t === "task_aborted" ||
      t === "turn_aborted"
    )
      return "idle";
    if (t === "task_started" || t === "user_message") return "active";
    // token_count / agent_message / reasoning etc. -> intra-turn, keep scanning
  }
  return "unknown";
}

// The single client -> transcript-tail classifier mapping. claude, codex, pi, grok
// and muse have a tail classifier; cursor/gemini return undefined, which every caller treats as
// "this client's transcript format isn't classified — defer" (the old
// `agentType !== "claude" && agentType !== "codex"` gate). A new jsonl client wires
// its classifier in here rather than adding another branch at each reconcile site.
// Kept daemon-side (not on the shared descriptor) so shared stays free of daemon
// types. Mirrors the parser.ts parseTranscriptFor dispatch.
const CLASSIFY_TRANSCRIPT_TAIL_BY_CLIENT: Partial<
  Record<AgentClientId, (tailContent: string) => TranscriptTurnState>
> = {
  claude: classifyTranscriptTail,
  codex: classifyCodexTranscriptTail,
  opencode: classifyOpencodeTranscriptTail,
  pi: classifyPiTranscriptTail,
  grok: classifyGrokTranscriptTail,
  muse: classifyMuseTranscriptTail,
  cursor: classifyCursorTranscriptTail,
  antigravity: classifyAntigravityTranscriptTail,
};

export function classifyTranscriptTailFor(
  agentType: AgentClientId,
): ((tailContent: string) => TranscriptTurnState) | undefined {
  return CLASSIFY_TRANSCRIPT_TAIL_BY_CLIENT[agentType];
}

// Decides whether the hook-driven status (lastSentAgentStatus) should be corrected
// against the transcript turn-state. The status hook is a last-write-wins latch: if
// a lifecycle transition is lost end-to-end (e.g. the Stop hook never reaches the
// daemon), the latch freezes at the wrong value and the heartbeat re-broadcasts it
// forever. The 2026-04-14 heartbeat-carries-status fix only repairs server<-daemon
// drift; it cannot repair a wrong *local* value -- this does.
//
// Corrects only on a positive structural signal in either direction, deferring on
// anything ambiguous, so it can never be wrong:
//   - active (working/thinking) but transcript ended its turn  -> idle (lost Stop)
//   - quiet (idle/connected) but transcript is mid-turn         -> working (lost activity hook)
// Everything else is untouched: a genuine long tool run is `active` (never flipped to
// idle), `unknown` defers, and permission_blocked/resuming/stopped/compacting are
// owned by other code paths.
export function reconciledStatus(
  stored: AgentStatus | undefined,
  turn: TranscriptTurnState,
): AgentStatus | null {
  const isActive = stored === "working" || stored === "thinking";
  const isQuiet = stored === "idle" || stored === "connected";
  if (isActive && turn === "idle") return "idle";
  if (isQuiet && turn === "active") return "working";
  return null;
}

// reconciledStatus with background-task awareness layered on:
//   - a turn-ended correction lands on "waiting" instead of "idle" while the
//     transcript still holds open background work (the harness will re-invoke);
//   - a stored "waiting" self-heals in both directions: forward to "working"
//     when the transcript went active (task notification arrived but the
//     activity hook was lost), and down to "idle" once the turn is ended with
//     no open work left (lost final Stop hook). Ambiguity defers, as ever.
//   - a stored DECLARED verdict ("dormant" / "done") wakes forward to "working"
//     when the transcript went active and otherwise holds: the agent said so,
//     and the declaration is spent only by the next turn start (which is that
//     very wake). A declaration made this turn also outranks the open-task
//     "waiting" on any correction that would otherwise land on idle.
export function reconciledStatusWithTasks(
  stored: AgentStatus | undefined,
  turn: TranscriptTurnState,
  hasOpenTasks: boolean,
  declared: "dormant" | "done" | null = null,
): AgentStatus | null {
  if (stored === "dormant" || stored === "done") {
    return turn === "active" ? "working" : null;
  }
  if (stored === "waiting") {
    if (turn === "active") return "working";
    if (turn === "idle" && !hasOpenTasks) return declared ?? "idle";
    return null;
  }
  const base = reconciledStatus(stored, turn);
  if (base !== "idle") return base;
  return declared ?? (hasOpenTasks ? "waiting" : "idle");
}

// The role of the most recent *real* (non-system/meta) message in a Claude JSONL
// tail, or null if none parses. Mirrors classifyTranscriptTail's role logic so the
// two stay consistent. Used to recover a stuck permission_blocked: an answered
// prompt's tail ends in a USER turn (the AskUserQuestion answer / a permissioned
// tool's tool_result is a type:"user" entry appended after the blocking assistant
// tool_use), while a still-pending prompt ends in the assistant tool_use.
export function transcriptTailLastRealRole(
  tailContent: string,
): "user" | "assistant" | null {
  const lines = tailContent.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let d: { type?: string; message?: { role?: string } };
    try {
      d = JSON.parse(line);
    } catch {
      continue; // partial/corrupt line (mid-write tail) -> skip
    }
    const role =
      d.message?.role ??
      (d.type === "user" || d.type === "assistant" ? d.type : undefined);
    if (role === "user" || role === "assistant") return role;
    // system/meta entry -> keep scanning for the last real message
  }
  return null;
}

// The wall-clock timestamp of the most recent *real* message in a Claude JSONL
// tail (epoch ms), or null when none parses or carries one. Same scan as
// transcriptTailLastRealRole, reading the `timestamp` field real turns carry and
// meta lines don't.
//
// This is the honest "when did anything actually happen" clock, and file mtime is
// NOT: metadata touches rewrite mtime with no new content (2026-08-03 — two
// transcripts whose last real message was 13 days old carried an mtime from that
// morning). Any gate measured in days must use this, not fs.statSync.
export function transcriptTailLastRealTimestamp(
  tailContent: string,
): number | null {
  const lines = tailContent.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let d: { type?: string; timestamp?: unknown; message?: { role?: string } };
    try {
      d = JSON.parse(line);
    } catch {
      continue; // partial/corrupt line (mid-write tail) -> skip
    }
    const role =
      d.message?.role ??
      (d.type === "user" || d.type === "assistant" ? d.type : undefined);
    if (role !== "user" && role !== "assistant") continue; // system/meta -> keep scanning
    if (typeof d.timestamp !== "string") return null;
    const ms = Date.parse(d.timestamp);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

// permission_blocked is a latch with no other recovery path: the daemon doesn't
// drive AskUserQuestion resolution, reconciledStatus deliberately skips it, and the
// pane reconcile can't tell an answered poll from a pending one. So a lost resume
// "working" hook freezes the session in "Needs You". Recover only on the positive
// signal that the prompt was answered -- the transcript tail's last real message is
// a user turn. A still-pending prompt ends in the assistant tool_use (lastRole
// "assistant") and is left untouched, so this can never clear a live prompt.
export function permissionBlockedRecoveryTarget(
  stored: AgentStatus | undefined,
  lastRealRole: "user" | "assistant" | null,
): AgentStatus | null {
  if (stored !== "permission_blocked") return null;
  return lastRealRole === "user" ? "working" : null;
}

// In bypassPermissions mode Claude Code still emits permission_prompt
// Notifications for tools it auto-approves; those are phantom blocks (the agent
// never pauses) and must be rewritten to "working" to avoid a dangling web
// Approve/Deny dialog. Two blocks are real in every mode: AskUserQuestion (the
// status hook tags it via `message`) and a PermissionRequest (`dialog`), which
// Claude Code fires only for a dialog it puts on screen, such as a hook's "ask".
export function isPhantomBypassPermissionBlock(
  status: string | undefined,
  permissionMode: string | undefined,
  message: string | undefined,
  dialog?: boolean,
): boolean {
  if (status !== "permission_blocked") return false;
  if (permissionMode !== "bypassPermissions") return false;
  if (dialog) return false;
  return !(message || "").startsWith("AskUserQuestion");
}

// Decide whether one hook event's permission_blocked should be suppressed as a phantom
// bypass auto-approve, accounting for a real block already open. Both sets are mutated
// in place across the event stream for a session:
//   - a PreToolUse AskUserQuestion hook (message="AskUserQuestion") opens `blocked`
//   - a PermissionRequest (`dialog`) opens `dialogs`
//   - any non-blocked status closes both (the answer landed and the agent moved on)
// While either is open, a context-free permission_blocked Notification is the agent
// genuinely waiting — not a phantom — so it must not be suppressed. This is what keeps
// the web honest ("waiting for input", not "working/stuck") while a prompt is on screen.
export function classifyBypassBlock(
  blocked: Set<string>,
  sessionId: string,
  status: string | undefined,
  permissionMode: string | undefined,
  message: string | undefined,
  dialogs?: Set<string>,
  dialog?: boolean,
): { suppress: boolean } {
  if (
    status === "permission_blocked" &&
    (message || "").startsWith("AskUserQuestion")
  ) {
    blocked.add(sessionId);
  } else if (status && status !== "permission_blocked") {
    blocked.delete(sessionId);
    dialogs?.delete(sessionId);
  }
  if (status === "permission_blocked" && dialog) dialogs?.add(sessionId);
  const suppress =
    isPhantomBypassPermissionBlock(status, permissionMode, message, dialog) &&
    !blocked.has(sessionId) &&
    !dialogs?.has(sessionId);
  return { suppress };
}

// Reads the last ~64KB of a file as UTF-8 without loading the whole thing --
// transcripts run to MBs and this is called per-session on every heartbeat.
export function readFileTailSync(
  filePath: string,
  maxBytes = 64 * 1024,
): string {
  const fd = fs.openSync(filePath, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const { start, len } = tailRange(size, maxBytes);
    if (len <= 0) return "";
    const buf = Buffer.allocUnsafe(len);
    fs.readSync(fd, buf, 0, len, start);
    return buf.toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function tailRange(
  size: number,
  maxBytes: number,
): { start: number; len: number } {
  const start = Math.max(0, size - maxBytes);
  return { start, len: size - start };
}

// The promise twin of readFileTailSync, for the hook path: a settle and a
// permission prompt each read a transcript tail, and the hook server runs on
// the daemon's loop.
export async function readFileTailAsync(
  filePath: string,
  maxBytes = 64 * 1024,
): Promise<string> {
  const fh = await fs.promises.open(filePath, "r");
  try {
    const size = (await fh.stat()).size;
    const { start, len } = tailRange(size, maxBytes);
    if (len <= 0) return "";
    const buf = Buffer.allocUnsafe(len);
    const { bytesRead } = await fh.read(buf, 0, len, start);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    await fh.close();
  }
}
