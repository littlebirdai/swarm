// Typing message text into an agent's composer through tmux.
//
// Shared by the daemon's injection path and the `cast claude` wrapper. In a
// terminal, an unbracketed newline is the Enter key; preserving it would split a
// multiline prompt into multiple submissions. Verified clients receive a
// bracketed paste, while unverified clients receive one flattened prompt.

import {
  AGENT_CLIENTS,
  type AgentClientId,
} from "@codecast/agent-clients/agentClients";
import * as fs from "node:fs";
import { randomUUID } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import { targetSession, withTmuxSession } from "./tmuxRoute.js";

/**
 * Literal text as the argument of `send-keys -l`.
 *
 * tmux's command parser ends a command at an argument whose last character is
 * an unescaped `;` and drops that character (cmd-parse.y,
 * cmd_parse_from_arguments): `send-keys -l 'abc;'` types `abc`, and a lone
 * `;` types nothing. The one escape it honours is a backslash right before
 * that final `;`, which the parser turns back into the semicolon, so text
 * ending in `;` goes out with a `\` inserted before it. Only the last
 * character is read this way; a `;` anywhere else is sent as typed.
 *
 * Why it matters: typed delivery writes a message in 128-character chunks, so
 * every chunk that happened to end on a `;` lost it. A trigger prompt typed
 * into jx7b88a on 2026-10-05 reached Claude six characters short, the
 * transcript never matched the payload the receipt was waiting for, and the
 * daemon wrote the same message five times over 100 minutes.
 */
export function tmuxLiteralArg(text: string): string {
  return text.endsWith(";") ? `${text.slice(0, -1)}\\;` : text;
}

/** Runs `tmux <args>`. Injected so callers retain their own timeout/env policy. */
export type TmuxExec = (args: string[]) => Promise<unknown>;

/**
 * Whether the client running in the pane enables bracketed-paste mode. Unknown
 * or absent type means Claude, matching the daemon's historical default.
 */
export function clientAcceptsBracketedPaste(
  agentType?: AgentClientId,
): boolean {
  return (
    AGENT_CLIENTS[agentType ?? "claude"].capabilities.bracketedPaste === true
  );
}

/**
 * Text with no bracketed-paste marker left in it. A message carrying
 * `ESC[201~` would end the paste it is wrapped in, and the rest of it would
 * reach the agent as typed keys (a newline there submits). Removing a marker
 * can join the text around it into a new one, so this repeats until none is left.
 */
function withoutPasteMarkers(text: string): string {
  let out = text;
  while (/\x1b\[20[01]~/.test(out)) out = out.replace(/\x1b\[20[01]~/g, "");
  return out;
}

/**
 * Shape message text for terminal injection. Line endings are normalized,
 * trailing newlines are removed so the caller's discrete Enter submits, and
 * unbracketed transports flatten internal newlines to keep the prompt whole.
 */
export function prepareInjectedContent(
  content: string,
  opts: { bracketed: boolean },
): string {
  const normalized = withoutPasteMarkers(content)
    .replace(/\r\n?/g, "\n")
    .replace(/\n+$/, "");
  const shaped = opts.bracketed ? normalized : normalized.replace(/\n/g, " ");
  // An empty paste would leave an existing draft untouched; the following Enter
  // could then submit that draft. A single space safely makes the paste explicit.
  return shaped || " ";
}

// One `send-keys -l` per chunk, small ones. Claude Code reads a single input
// burst of roughly 500 characters or more as a paste even without bracket
// markers, and wraps it in <pasted_content> like any other (2.1.289: 450 typed
// clean, 512 wrapped).
const TYPED_CHUNK_CHARS = 128;

// Small chunks alone do not keep reads small. A client starved of CPU reads
// whatever piled up in the pty since its last read, so at load 240 an idle
// composer read the chunks of a 7 KB message as one burst, opened a paste that
// never closed, and took every later Enter as a newline: the message sat
// unsent while the session's queue grew behind it (jx76c85, 2026-10-05). So
// the next chunk waits until the pane shows the last one, which proves the
// client has read it. The wait is bounded; past it typing goes on as before.
const TYPED_ECHO_BUDGET_MS = 5_000;
const TYPED_ECHO_TAIL_CHARS = 24;

/** Text with whitespace, box-drawing frame glyphs and scrollbar glyphs
 *  removed, so a composer's soft wraps, borders and scrollbar never break a
 *  comparison with the payload. Grok draws a scrollbar inside its composer box
 *  once a draft outgrows it (`█` thumb, `▴`/`▾` ends), one glyph per row. */
export const stripComposerChrome = (s: string) => s.replace(/[\s─-▟▴▾]+/g, "");

// Newline keys whose byte can ride inside a literal chunk: tmux sends the "\n"
// in `send-keys -l` as the same 0x0a byte C-j sends, so a multi-line message
// goes in a few writes instead of one write per line.
const LITERAL_NEWLINE: Record<string, string> = { "C-j": "\n" };

/**
 * Paste text through a temporary tmux buffer. `-p` asks tmux to bracket the
 * payload when the foreground application enabled that mode. If buffer-based
 * paste fails, raw `send-keys -l` is still safe because its fallback payload is
 * flattened first.
 */
export async function pasteTextIntoPane(
  exec: TmuxExec,
  target: string,
  text: string,
  bracketed = true,
): Promise<void> {
  // Buffers live on one tmux server, and load-buffer and delete-buffer name
  // no target to route by: outside the target session's scope they reached
  // the shared server while paste-buffer reached the session's own, and every
  // paste failed with "no buffer" (2026-10-07).
  const session = targetSession(target);
  if (session)
    return withTmuxSession(session, () =>
      pasteThroughBuffer(exec, target, text, bracketed),
    );
  return pasteThroughBuffer(exec, target, text, bracketed);
}

async function pasteThroughBuffer(
  exec: TmuxExec,
  target: string,
  text: string,
  bracketed: boolean,
): Promise<void> {
  const payload = prepareInjectedContent(text, { bracketed });
  const id = `cc-${process.pid}-${randomUUID()}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codecast-paste-"));
  const tmpFile = path.join(tmpDir, "payload");
  let bufferLoaded = false;
  try {
    fs.writeFileSync(tmpFile, payload, { flag: "wx", mode: 0o600 });
    await exec(["load-buffer", "-b", id, tmpFile]);
    bufferLoaded = true;
    await exec(["paste-buffer", "-p", "-t", target, "-b", id, "-d"]);
  } catch (error) {
    if (bufferLoaded) throw error;
    await exec([
      "send-keys",
      "-t",
      target,
      "-l",
      tmuxLiteralArg(prepareInjectedContent(payload, { bracketed: false })),
    ]);
  } finally {
    // `paste-buffer -d` removes the buffer on success. If paste itself fails,
    // however, tmux retains the named buffer (and its potentially sensitive
    // prompt text), so explicitly delete every buffer we successfully loaded.
    if (bufferLoaded) {
      try {
        await exec(["delete-buffer", "-b", id]);
      } catch {}
    }
    try {
      fs.unlinkSync(tmpFile);
    } catch {}
    try {
      fs.rmdirSync(tmpDir);
    } catch {}
  }
}
