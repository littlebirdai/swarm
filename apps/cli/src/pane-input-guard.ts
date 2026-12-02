import { type ProcRow, descendantRows } from "./processTable.js";
import type { LivenessVerdict } from "@codecast/sessions/liveness";
import { isRecognizedAgentComm } from "./sessionProcessMatcher.js";
import { redactSecrets } from "./redact.js";
import { TerminalHoldError } from "./terminalHold.js";
import {
  isGrokTrustDialog,
  isCodexTrustDialog,
  isCodexUpdateDialog,
  isClaudeRewindDialog,
  agentAtLoginScreen,
} from "./tmuxPaneState.js";
import {
  limitDialogOnPane,
  parseInteractivePrompt,
} from "./interactivePrompt.js";

export function panePresenceFromProcesses(
  panePids: number[],
  procs: ProcRow[],
): LivenessVerdict {
  if (!panePids.length || !procs.length) return "unverifiable";
  let unknown = false;
  for (const pid of panePids) {
    const roots = procs.filter((row) => row.pid === pid);
    if (roots.length !== 1) {
      unknown = true;
      continue;
    }
    const tree = [roots[0], ...descendantRows(procs, pid)];
    if (
      tree.some((row) =>
        isRecognizedAgentComm(row.command.trim().split(/\s+/)[0] ?? ""),
      )
    )
      return "live";
  }
  return unknown ? "unverifiable" : "exited";
}

/**
 * Accept Claude Code's workspace trust dialog by SELECTING the affirmative
 * option, never by pressing a key blind. Returns true once it confirmed.
 *
 * The dialog, verified against Claude Code 2.1.259:
 *
 *     ❯ No, exit
 *       Yes, I trust this folder
 *     Enter to confirm · Esc to cancel
 *
 * "No, exit" is the DEFAULT highlight. So the bare Enter this used to send chose
 * it, the agent quit, the pane died, the resume rebuilt it, and the next Enter
 * killed it again — an unbounded loop that never delivered (jx745rs5). Escape is
 * no better: it is this dialog's cancel, which is the same "No, exit". The 2026-08-21
 * fix swapped Escape for Enter and moved the check earlier, but both keys share
 * the real defect — they act on a selection nobody read.
 *
 * Hence the loop below: read the dialog, move the highlight onto the line that
 * grants trust, re-read to prove it moved, and only then confirm. If the
 * highlight cannot be placed, press NOTHING and let the caller retry or escalate.
 * Never confirming is recoverable; confirming the wrong option is not.
 */
export type TrustPromptStep =
  | { action: "confirm"; option: string }
  | { action: "move"; key: "Down" | "Up"; times: number }
  | { action: "none"; reason: string };

/**
 * What to do about the trust dialog currently on the pane — the whole decision,
 * as a pure function of what is rendered, so it can be tested against real
 * captures instead of against a live agent.
 *
 * "confirm" is returned ONLY when the highlight is provably on the affirmative
 * option. Everything uncertain returns "none", which presses nothing.
 */
// › is codex's cursor glyph, and its options are numbered ("› 1. Yes,
// continue"), so the pattern has to tolerate a number between the cursor and
// the option text or the codex dialog reads as "no affirmative option" and we
// press nothing forever (ct-49609). Claude numbers its options too on some
// builds ("❯ 1. Yes, I trust this folder").
const TRUST_AFFIRMATIVE_ROW = /^\s*[❯›>]?\s*(?:\d+[.)]\s*)?Yes\b/i;

export const isTrustAffirmativeRow = (line: string) =>
  TRUST_AFFIRMATIVE_ROW.test(line) && !/Yes,\s*I accept\b/i.test(line);

export function planTrustPromptStep(lines: string[]): TrustPromptStep {
  return planHighlightStep(lines, isTrustAffirmativeRow);
}

/**
 * The same decision for any option of any select list: `isTarget` names the
 * row to land on. The bottom-most matching row wins, because a live dialog is
 * the last thing painted and scrollback above it can repeat an option's words.
 */
export function planHighlightStep(
  lines: string[],
  isTarget: (line: string) => boolean,
): TrustPromptStep {
  const CURSOR = /^\s*[❯›>]\s*\S/;
  let targetIdx = -1;
  for (let i = lines.length - 1; i >= 0 && targetIdx < 0; i--)
    if (isTarget(lines[i])) targetIdx = i;
  if (targetIdx < 0)
    return {
      action: "none",
      reason: "the option to select is not on the pane",
    };
  // The cursor NEAREST the target option, not the first one on the pane:
  // codex prints "> You are in <cwd>" five lines above the menu, and reading
  // that as the highlight sent Down keystrokes at a dialog whose cursor was
  // already on "Yes". The menu's cursor is inside the option list, and the
  // target option is in that list, so proximity picks it (ct-49609).
  const cursorIdx = lines.reduce(
    (best, line, i) =>
      CURSOR.test(line) &&
      (best < 0 || Math.abs(i - targetIdx) < Math.abs(best - targetIdx))
        ? i
        : best,
    -1,
  );
  if (cursorIdx < 0)
    return { action: "none", reason: "cannot see which option is highlighted" };
  if (cursorIdx === targetIdx)
    return { action: "confirm", option: lines[targetIdx].trim() };
  const delta = targetIdx - cursorIdx;
  return {
    action: "move",
    key: delta > 0 ? "Down" : "Up",
    times: Math.abs(delta),
  };
}

// A select list row names this label: the cursor glyph and a right-hand
// description column are chrome around it.
export function selectRowHasLabel(line: string, label: string): boolean {
  return (
    line
      .replace(/^\s*[❯›>]?\s*/, "")
      .split(/\s{3,}/)[0]
      .trim() === label.trim()
  );
}

export class InputBlockedError extends Error {
  // What the held message shows its sender; a dialog by default.
  readonly holdReason: string;
  // The pane rows the hold was decided on, shown beside the held message so
  // the person choosing between Cancel and Send anyway sees what we saw.
  readonly screen?: string;
  constructor(
    reason: string,
    holdReason = "waiting for a human answer in the terminal",
    screen?: string,
  ) {
    super(`AGENT_STDIN_NOT_READY: ${reason}; message remains pending`);
    this.holdReason = holdReason;
    this.screen = screen;
  }
}

// An agent at its own login screen: nothing typed into the pane can sign it
// in, so the message is held with the one step that frees it.
export function signedOutError(
  agentType: string | undefined,
  screen?: string,
): InputBlockedError {
  const agent =
    agentType === "cursor" ? "cursor-agent" : (agentType ?? "the agent");
  const login =
    agentType === "cursor"
      ? "cursor-agent login"
      : agentType === "codex" || agentType === "grok"
        ? `${agentType} login`
        : "its login";
  return new InputBlockedError(
    `${agent} is signed out on this machine`,
    `${agent} is signed out on this machine: run \`${login}\` there, then restart the session`,
    screen,
  );
}

// The bottom of a pane, where a dialog and the composer under it sit,
// redacted: it syncs beside the held message and goes to daemon.log.
const HOLD_SCREEN_ROWS = 40;

export function holdScreen(pane: string): string {
  return redactSecrets(
    pane.replace(/\s+$/, "").split("\n").slice(-HOLD_SCREEN_ROWS).join("\n"),
  );
}

// An error the delivery layer must see as is: a pane holding for a human, a
// write it must reconcile before writing again, or a write cap that is spent.
// No fallback (a resume, a repair, a second pane) may swallow one of these and
// write the message somewhere else.
export function isDeliveryVerdict(err: unknown): boolean {
  if (err instanceof InputBlockedError || err instanceof TerminalHoldError)
    return true;
  return /^(AGENT_STDIN_NOT_READY|TMUX_SERVER_BUSY|INJECT_UNVERIFIED|INJECT_EXHAUSTED):/.test(
    err instanceof Error ? err.message : String(err),
  );
}

// Is this "menu" the message being delivered, sitting in the composer? Typed
// text renders in the composer as itself, so a message that is a numbered list
// scrolls to "❯ 1. …" over its "2. …" rows: exactly a dialog with its cursor on
// option 1. Every option is then a run of the payload's own text (the last one
// cut off at the frame), which a real dialog's options never are unless the
// message quotes them.
export function promptIsOwnText(
  prompt: { options: Array<{ label: string }> },
  ownText: string | undefined,
): boolean {
  if (!ownText) return false;
  const flat = (text: string) => text.replace(/\s+/g, " ").trim();
  const own = flat(ownText);
  return prompt.options.every(
    (option) =>
      flat(option.label).length > 0 && own.includes(flat(option.label)),
  );
}

function assertPromptAbsent(
  pane: string,
  ownText?: string,
  pastDialog = false,
): void {
  // A blank capture is a pane between a clear and its next draw (claude clears
  // the screen as it boots), not a dialog: refused for a short retry, never
  // held for a human answer. Holding it cost 29 of 39 launches a 45s hold on
  // 2026-09-24.
  if (!pane.trim())
    throw new Error(
      "AGENT_STDIN_NOT_READY: terminal capture is empty; message remains pending",
    );
  // The person saw the held screen and chose Send anyway.
  if (pastDialog) return;
  // Folder-trust is answered by acceptTrustPrompt, not held as a card. Grok's
  // y/n dialog currently fails parseInteractivePrompt (no numbered rows, no
  // cursor), but skipping the detectors here keeps a future parse from parking
  // delivery on a dialog the launch path already knows how to dismiss.
  // The Rewind picker is a modal ensureTmuxReady cancels with Escape, not a question.
  if (
    isGrokTrustDialog(pane) ||
    isCodexTrustDialog(pane) ||
    isCodexUpdateDialog(pane) ||
    limitDialogOnPane(pane) ||
    isClaudeRewindDialog(pane)
  )
    return;
  const signedOutAgent = agentAtLoginScreen(pane);
  if (signedOutAgent) throw signedOutError(signedOutAgent, holdScreen(pane));
  const prompt = parseInteractivePrompt(pane, true);
  if (prompt && !promptIsOwnText(prompt, ownText))
    throw new InputBlockedError(
      "terminal is waiting for a human answer",
      undefined,
      holdScreen(pane),
    );
}

// The check every paste runs before it touches the pane, whoever wrote the
// message: a person in the composer or a session's cast send. The pane does
// not care who is typing, and keying this on the author is how a typed
// message pasted into a dialog that had just refused a session message
// (2026-09-15). Card answers (polls) never reach this: they answer the dialog.
export function inputGuard(
  capture: () => Promise<string>,
  ownText?: string,
  pastDialog = false,
): () => Promise<void> {
  let blocked: Error | undefined;
  return async () => {
    if (blocked) throw blocked;
    try {
      assertPromptAbsent(await capture(), ownText, pastDialog);
    } catch (err) {
      blocked =
        err instanceof InputBlockedError
          ? err
          : new Error(
              `AGENT_STDIN_NOT_READY: terminal capture failed: ${err instanceof Error ? err.message : String(err)}`,
            );
      throw blocked;
    }
  };
}
