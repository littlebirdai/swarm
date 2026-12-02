import {
  type InteractivePrompt,
  isTitledRule,
  isMenuFooterRow,
  COMPOSER_CARET_ROW,
} from "./interactivePrompt.js";
import { createHash } from "node:crypto";
import {
  type ApiErrorBannerKind,
  isLocalCommandLine,
  classifyApiErrorBanner,
} from "@codecast/agent-clients/apiErrorBanner";
import { claudeBannerText } from "./parser.js";
import {
  CLAUDE_OVERPAINTED_RULE,
  CLAUDE_COMPOSER_SCROLLED_ABOVE,
  CLAUDE_TURN_STATUS_LINE,
  type TmuxLiveState,
} from "./tmuxPaneState.js";
import * as fs from "fs";
import type { AgentStatus } from "@codecast/sessions/agentStatus";
import { findSessionJsonlPath } from "./session-file-index.js";
import { readFileTailSync } from "./transcript-turn-status.js";

// paneContentAfterLaunchEcho finds a script-launched command by this name in its echo.
export const LAUNCH_SCRIPTS_DIRNAME = "launch-scripts";

// Guard against a stale sidecar (a prior question's tool_input) being stamped onto the
// menu now on screen: only trust it when its first question matches the scraped one.
// Both are normalized to alphanumerics so the scrape's wrapping/glyph noise doesn't
// defeat the match; a 24-char overlap either way is a confident same-question signal.
export function sidecarMatchesScrape(
  questions: any[],
  scrapedQuestion: string,
): boolean {
  const norm = (s: string) =>
    String(s || "")
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "");
  const sq = norm(questions?.[0]?.question);
  const pq = norm(scrapedQuestion);
  if (sq.length < 8 || pq.length < 8) return false;
  return sq.includes(pq.slice(0, 24)) || pq.includes(sq.slice(0, 24));
}

// Build the AskUserQuestion card's `questions`: the hook's real tool_input when it's for
// THIS on-screen question (full option descriptions, header, multiSelect — all of which
// the box-art scrape loses), otherwise the scraped prompt as a graceful fallback.
export function resolveInteractiveQuestions(
  prompt: InteractivePrompt,
  sidecar: { questions: any[] } | null,
): any[] {
  if (sidecar && sidecarMatchesScrape(sidecar.questions, prompt.question))
    return sidecar.questions;
  return [
    {
      question: prompt.question,
      ...(prompt.header ? { header: prompt.header } : {}),
      ...(prompt.detail ? { detail: prompt.detail } : {}),
      options: prompt.options,
      ...(prompt.isConfirmation ? { isConfirmation: true } : {}),
      ...(prompt.multiSelect ? { multiSelect: true } : {}),
    },
  ];
}

// The synthetic poll the daemon emits for a live interactive prompt must carry a
// STABLE message id. checkForInteractivePrompt fires from several call sites
// (post-inject, post-resume, heartbeat) that can race inside the capture-delay
// window — all pass the pending guard before any of them sets it — and a
// timestamped uuid made each emit a distinct server row, so the same prompt
// rendered 4-5x in the UI. Keying the uuid on the prompt's *content* makes
// addMessages idempotent: addMessages upserts by (conversation_id, message_uuid),
// so identical prompts collapse to a single row no matter how many callers detect
// them. Distinct prompts still get distinct ids and render separately.
//
// Content alone does not name ONE prompt: Claude Code asks "Do you want to
// proceed?" with the same two options for every permission dialog. `anchor`
// is the newest transcript message the prompt sits under (jsonlPromptAnchor),
// so a later dialog with the same words, raised after more of the turn ran,
// gets its own row. Without it the new card upserted onto the answered one and
// rendered pre-answered, and the session sat on a dialog nobody was shown for
// 9 hours (jx7e7zm, 2026-11-04). Re-renders of one dialog share the anchor.
export function interactivePromptMessageUuid(
  sessionId: string,
  prompt: InteractivePrompt,
  anchor?: string | null,
): string {
  const canonical = JSON.stringify({
    q: prompt.question,
    o: prompt.options.map((o) => [o.label, o.description ?? ""]),
    c: !!prompt.isConfirmation,
    ...(anchor && { a: anchor }),
  });
  const digest = createHash("sha256")
    .update(canonical)
    .digest("hex")
    .slice(0, 16);
  return `interactive-prompt-${sessionId}-${digest}`;
}

// A real AskUserQuestion writes its tool_use to the session JSONL the instant it's
// emitted and blocks there until answered (verified: a ~17-min gap between the
// tool_use line and its tool_result). The file watcher syncs that tool_use as a
// full-fidelity AskUserQuestion card — header, multiSelect, and option descriptions
// intact. So when the live tmux menu IS that AskUserQuestion, a scraped card would be
// a degraded duplicate (bare labels, synthetic "Type something"/"Chat about this"
// rows, no header). Detect the pending tool_use so the scrape can defer to the
// authoritative JSONL path. Returns true only when the latest AskUserQuestion in the
// tail has no matching tool_result yet (i.e. still blocking).
export function jsonlHasPendingAskUserQuestion(jsonlText: string): boolean {
  let lastAskId: string | null = null;
  const resultIds = new Set<string>();
  for (const line of jsonlText.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: any;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const content = entry?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (
        block?.type === "tool_use" &&
        block?.name === "AskUserQuestion" &&
        block?.id
      ) {
        lastAskId = block.id;
      } else if (block?.type === "tool_result" && block?.tool_use_id) {
        resultIds.add(block.tool_use_id);
      }
    }
  }
  return lastAskId !== null && !resultIds.has(lastAskId);
}

// Does the transcript tail already hold this prose scraped off the pane? The pane
// draws markdown without its markers and rewraps it, so both sides are compared
// with markers and whitespace dropped, on the scrape's opening stretch.
export function jsonlHasAssistantProse(
  jsonlText: string,
  prose: string,
): boolean {
  const flat = (s: string) => s.replace(/[`*_#>\s]+/g, "");
  const head = flat(prose).slice(0, 120);
  if (!head) return false;
  for (const line of jsonlText.split("\n")) {
    if (!line.includes('"assistant"')) continue;
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry?.type !== "assistant") continue;
    const content = entry?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (
        block?.type === "text" &&
        typeof block.text === "string" &&
        flat(block.text).includes(head)
      )
        return true;
    }
  }
  return false;
}

export function sessionJsonlHasAssistantProse(
  sessionId: string,
  prose: string,
): boolean {
  const jsonlPath = findSessionJsonlPath(sessionId);
  if (!jsonlPath) return false;
  try {
    return jsonlHasAssistantProse(readFileTailSync(jsonlPath, 65536), prose);
  } catch {
    return false;
  }
}

/** The uuid of the newest user or assistant entry in a transcript tail: what a
 *  dialog on screen now was raised after. Bookkeeping entries (queued
 *  messages, attachments, system lines) can land while the dialog is open, so
 *  they never move the anchor. */
export function jsonlPromptAnchor(jsonlText: string): string | null {
  const lines = jsonlText.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    let entry: any;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (
      (entry?.type === "user" || entry?.type === "assistant") &&
      typeof entry.uuid === "string" &&
      entry.uuid
    )
      return entry.uuid;
  }
  return null;
}

export function sessionPromptAnchor(sessionId: string): string | null {
  const jsonlPath = findSessionJsonlPath(sessionId);
  if (!jsonlPath) return null;
  try {
    return jsonlPromptAnchor(readFileTailSync(jsonlPath, 65536));
  } catch {
    return null;
  }
}

export function sessionHasPendingAskUserQuestion(sessionId: string): boolean {
  const jsonlPath = findSessionJsonlPath(sessionId);
  if (!jsonlPath) return false;
  try {
    return jsonlHasPendingAskUserQuestion(readFileTailSync(jsonlPath, 65536));
  } catch {
    return false;
  }
}

// When the spend limit interrupts a turn mid-flight, the CLI writes its own
// one-line limit banner (isApiErrorMessage) to the JSONL before parking on the
// interstitial — that entry syncs through the watcher and already stamps the
// park server-side. The daemon must then ONLY suppress the scraped card, not
// stack a synthetic banner under the real one. True when the newest
// content-bearing JSONL entry is a limit-kind banner: an older banner followed
// by real turns means the park it recorded is over and a fresh park deserves a
// fresh banner.
export function jsonlTailEndsWithLimitBanner(jsonlText: string): boolean {
  return jsonlTailApiError(jsonlText) === "limit";
}

// The API error the newest content-bearing entry is, when it is one: its
// banner kind, "other" for an error no kind names (a 529, a 500, "prompt too
// long"), null when the tail ends on anything else. A turn that ends this way
// fires no Stop hook, only Claude Code's StopFailure.
export function jsonlTailApiError(
  jsonlText: string,
): ApiErrorBannerKind | "other" | null {
  let last: ApiErrorBannerKind | "other" | null = null;
  for (const line of jsonlText.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: any;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const content = entry?.message?.content;
    const text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content.find((b: any) => b?.type === "text")?.text
          : null;
    const hasContent =
      (typeof text === "string" && text.trim().length > 0) ||
      (Array.isArray(content) &&
        content.some(
          (b: any) => b?.type === "tool_use" || b?.type === "tool_result",
        ));
    if (!hasContent) continue;
    // A slash command run after the error (/model, /exit) starts no turn: the error is still the last word.
    if (typeof text === "string" && isLocalCommandLine(text.trimStart()))
      continue;
    last = entry?.isApiErrorMessage
      ? (classifyApiErrorBanner(
          typeof text === "string" ? claudeBannerText(entry, text) : text,
        ) ?? "other")
      : null;
  }
  return last;
}

// The Claude Code TUI renders its live UI (input box, or modal that replaces it) at the
// very bottom of the pane, bracketed by box-drawing separator runs. Everything above
// those separators is transcript — immutable history rendered as text — and must not
// influence inject decisions. Extracting the live region first means scrollback can
// never produce a false positive (the original bug: stale "Interrupted · What should
// Claude do instead?" transcript matched forever).
export function extractTmuxLiveRegion(paneContent: string): string {
  const lines = paneContent.replace(/\s+$/, "").split("\n");
  const TAIL = 25;
  const tail = lines.slice(-TAIL);
  const codexPrompt = tail
    .map((line) => /^\s*›(?:\s|$)/.test(line))
    .lastIndexOf(true);
  if (codexPrompt >= 0) {
    const beforePrompt = tail.slice(0, codexPrompt);
    const queue = beforePrompt
      .map((line) =>
        /^\s*• Messages to be submitted after next tool call \(press esc to interrupt and send immediately\)\s*$/.test(
          line,
        ),
      )
      .lastIndexOf(true);
    if (
      queue >= 0 &&
      beforePrompt
        .slice(queue + 1)
        .every((line) => !line.trim() || /^\s{2,}\S/.test(line))
    ) {
      return tail.slice(queue).join("\n");
    }
    const working = beforePrompt
      .map((line) => /^\s*• .+\([^\n]*esc to interrupt\)\s*$/.test(line))
      .lastIndexOf(true);
    if (
      working >= 0 &&
      beforePrompt.slice(working + 1).every((line) => !line.trim())
    ) {
      return tail.slice(working).join("\n");
    }
  }
  const isSep = (line: string) =>
    /^[─━]{20,}\s*$/.test(line) ||
    isTitledRule(line) ||
    CLAUDE_OVERPAINTED_RULE.test(line);
  const sepIdx: number[] = [];
  for (let i = 0; i < tail.length; i++) {
    if (isSep(tail[i])) sepIdx.push(i);
  }
  // A composer box taller than the tail leaves only its bottom rule in it: a
  // long typed draft renders in full, where a paste collapses to one chip line.
  // The pane then read "unknown" with no ❯ in view, and every later message
  // held until a person pressed Enter (jx76rqh, 2026-10-05). When nothing under
  // that lone rule is a dialog and the nearest rule above it opens onto the
  // composer caret, the box runs from there.
  let rows = tail;
  let boxTop = sepIdx.length >= 2 ? sepIdx[sepIdx.length - 2] : -1;
  if (sepIdx.length === 1) {
    const below = tail.slice(sepIdx[0] + 1);
    if (!below.some((line) => /[❯›]/.test(line) || isMenuFooterRow(line))) {
      const bottom = lines.length - tail.length + sepIdx[0];
      for (let i = bottom - 1; i >= 0; i--) {
        if (!isSep(lines[i])) continue;
        // A composer scrolled past its ❯ row opens onto the end of its draft,
        // not the caret; its own top rule names it.
        if (
          COMPOSER_CARET_ROW.test(lines[i + 1] ?? "") ||
          CLAUDE_COMPOSER_SCROLLED_ABOVE.test(lines[i])
        ) {
          rows = lines;
          boxTop = i;
        }
        break;
      }
    }
  }
  if (boxTop >= 0) {
    // Input box: take the box body AND everything below the box (the footer).
    // The footer is where Claude Code renders "esc to interrupt" while it is
    // generating — and the input box (❯) stays visible the whole time for
    // type-ahead. Slicing to `bot` (box body only) hid that marker, so a busy
    // agent showing its input box was misclassified "idle" and we pasted into
    // it; the queued text never submitted, never acked, and retried forever.
    // Nothing but the live footer renders below the box, so this can't pull in
    // scrollback (the reason the region is narrowed in the first place).
    const top = boxTop;
    // Claude Code v2.1.270 stopped printing "esc to interrupt" in that footer.
    // The running turn's only marker is now its own status line, rendered
    // above the box ("✶ Perambulating… (50s · ↓ 161 tokens)"). Carry that line
    // in from anywhere below the newest transcript item (⏺): Claude Code renders
    // queued messages, a "⎿ Tip:" line and notices like "✔ Update installed"
    // between the two, and reading only the nearest line classified a busy pane
    // idle, which licensed a second write of a message the agent had queued
    // (2026-09-29, jx74ek4). It cannot be scrollback: the finished form reads
    // differently, and everything above the newest ⏺ is left out.
    let status: string[] = [];
    for (let i = top - 1; i >= 0 && !/^⏺/.test(rows[i]); i--) {
      if (CLAUDE_TURN_STATUS_LINE.test(rows[i])) {
        status = [rows[i]];
        break;
      }
    }
    // The box's top rule stays in the region: it is how the classifier tells
    // the composer row ("❯ 5) …", a typed draft) from a dialog's cursor row
    // (isComposerRow).
    return [...status, ...rows.slice(top)].join("\n");
  }
  if (sepIdx.length === 1) {
    // Modal or busy indicator: one separator, content lives below it. The
    // rule stays in, as for a box (isComposerRow).
    return tail.slice(sepIdx[0]).join("\n");
  }
  // No separators visible — could be spinner-only or unusual UI. Use a tight tail
  // (5 lines) so transcript text from older turns can't reach the classifier.
  return tail.slice(-5).join("\n");
}

// Every tmux launch types `env -u CLAUDECODE … <agent> …` into a fresh shell,
// so pane content ABOVE that echoed command is shell-startup noise, not agent
// output. On a machine whose rc files print errors at startup (e.g. a bash
// completions file sourced by zsh emitting "command not found"), scanning the
// whole pane tripped the fatal-error check on the first readiness poll and
// killed every auto-resume in a loop — the tmux existed for <1s at a time, so
// the web "attach" command never found it. Returns only content BELOW the echo
// line (the echo itself is excluded: it contains the agent binary name and, on
// fancy shell themes, a ❯ prompt glyph — both false-positive readiness
// signals). When no echo is visible the agent TUI has scrolled it away — along
// with the noise above it — so the full capture is safe to scan.
// The LAST echo: the launch is typed into a login shell before its rc files
// run, so the terminal echoes it as typeahead, the rc noise prints, and
// readline echoes it again after the prompt. Cutting at the first echo read a
// mirrored ~/.bash_profile's brew error as a failed launch on every cloud
// session (2026-10-04).
// A launch longer than PANE_TYPED_LINE_MAX is typed as `. '<launch script>'`
// (typeIntoPane), so its echo names the script directory instead; missing
// that shape read rc noise as a crash on every resume of a migrated session
// and restarted it without its history (2026-10-09).
export function paneContentAfterLaunchEcho(paneContent: string): string {
  const idx = Math.max(
    paneContent.lastIndexOf("env -u CLAUDECODE"),
    paneContent.lastIndexOf(`/${LAUNCH_SCRIPTS_DIRNAME}/`),
  );
  if (idx < 0) return paneContent;
  const nl = paneContent.indexOf("\n", idx);
  return nl >= 0 ? paneContent.slice(nl + 1) : "";
}

// Keys that answer the picker. The recorded session directory is the truth
// about where the session ran and is preselected, so Enter alone takes it.
// When that directory does not exist on this machine (a checkout that lives
// elsewhere here) the current directory is the only one Codex can open.
export function planResumeCwdPickerKeys(
  text: string,
  exists: (p: string) => boolean = fs.existsSync,
): string[] {
  const sessionDir = text
    .match(/1\.\s*Use session directory \(([^)]+)\)/)?.[1]
    ?.trim();
  return sessionDir && exists(sessionDir) ? ["Enter"] : ["Down", "Enter"];
}

// Pane-state status reconcile — the tmux-session counterpart to
// reconcileStatusFromTranscript. For a tmux-managed session the live pane is the
// authoritative "is the agent busy right now" signal: the transcript can't tell
// that a finished agent is idle when its last turn was cut off mid-tool (the JSONL
// ends without an `end_turn` and reads "active" forever), and a daemon restart
// wipes lastSentAgentStatus so the heartbeat re-asserts the server's stale active
// status indefinitely. The pure decision below corrects only on a positive pane
// signal, mirroring reconciledStatus:
//   - idle pane + stale-active (or post-restart unknown) status -> idle
//   - busy pane + quiet (or post-restart unknown) status        -> working
// Modal/exited/unknown panes defer. classifyTmuxLiveState checks busy/modal
// patterns before "idle" (a busy agent's type-ahead input box reads "busy", not
// "idle"), so a false idle can't slip through.
//
// permission_blocked is treated as recoverable here too — but ONLY because the
// sole caller (reconcileStatusFromPane via checkForInteractivePrompt) runs this
// AFTER parseInteractivePrompt confirmed there is NO interactive menu on the pane.
// So an idle/busy pane with a permission_blocked latch means the AskUserQuestion
// was dismissed/answered and the resume hook was lost. This is the tmux fix for
// "session parked on a buffered AskUserQuestion shows working/needs-input forever":
// Claude Code buffers the question's tool_use out of the JSONL until answered, so
// the transcript can't see it and reconcileStatusFromTranscript must defer to this
// pane signal for tmux sessions. While the menu IS up, classifyTmuxLiveState reads
// it as rewind/unknown (and the caller defers anyway), so the block can't be
// cleared out from under a still-waiting agent.
export function paneReconcileTarget(
  state: TmuxLiveState,
  stored: AgentStatus | undefined,
): AgentStatus | null {
  if (state === "idle") {
    // "hibernated" is here as a backstop: the pane exists, so the park is over
    // whatever cleared it (or failed to).
    const staleActive =
      stored === "working" ||
      stored === "thinking" ||
      stored === "connected" ||
      stored === "permission_blocked" ||
      stored === "hibernated";
    // A parked "waiting" is re-derived too: the caller runs the settle verdict
    // again, which re-checks the open tasks against live processes — a task
    // that died without a notice drains the session back to idle here instead
    // of sitting parked until the quiet-time decay. A stored "idle" re-derives
    // for the same reason in the OTHER direction: a false task-death verdict
    // (e.g. a stale cached agent pid condemning live watchers) collapses
    // waiting → idle, and without this leg nothing ever climbs back — the
    // session sits in needs-input while a live watcher stands. The re-derive
    // is O(transcript delta) and publishes only when the verdict changes.
    return stored === undefined ||
      staleActive ||
      stored === "waiting" ||
      stored === "dormant" ||
      stored === "idle"
      ? "idle"
      : null;
  }
  if (state === "busy") {
    // The settle verdicts count as quiet too: a busy pane over a parked
    // ("waiting" / "dormant" / "done") session is the wake whose activity hook
    // was lost — promote it, or the row stays filed as parked while it works.
    const quiet =
      stored === undefined ||
      stored === "idle" ||
      stored === "connected" ||
      stored === "permission_blocked" ||
      stored === "waiting" ||
      stored === "dormant" ||
      stored === "done" ||
      stored === "hibernated";
    return quiet ? "working" : null;
  }
  return null;
}
