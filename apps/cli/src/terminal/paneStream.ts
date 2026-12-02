import { redactSecrets } from "../redact.js";
import { tmuxRun } from "../tmux.js";
import {
  hasSessionServer,
  sessionServerSockets,
  targetSession,
  withTmuxSession,
} from "../tmuxRoute.js";
import { TMUX_SESSION_SOCKET_PREFIX } from "@codecast/daemon/sshAttach";
import {
  PANE_CAPTURE_INTERVAL_MS,
  PANE_CLIPBOARD_MAINTAIN_MS,
  PANE_CLIPBOARD_POLL_MS,
  PANE_CLIPBOARD_WINDOW_MS,
  PANE_HEARTBEAT_MS,
  PANE_INPUT_CHUNK_BYTES,
  PANE_LEASE_MS,
  PANE_TYPING_INTERVAL_MS,
  PANE_TYPING_WINDOW_MS,
  isValidPaneTarget,
} from "@codecast/daemon/terminalStream";
import {
  TERMINAL_MAX_CLIPBOARD_BYTES,
  TERMINAL_MAX_SCREEN_BYTES,
} from "@codecast/relay-contract";

export interface PaneSnapshot {
  frame: string;
  cols: number;
  rows: number;
  cursorX: number;
  cursorY: number;
}

export type PaneFrame =
  | {
      screen: {
        text: string;
        cols: number;
        rows: number;
        cursor_x: number;
        cursor_y: number;
      };
      error: null;
    }
  | { screen: null; error: string };

export interface PaneRelay {
  publishFrame: (frame: PaneFrame) => boolean;
  publishClipboard: (text: string) => void;
  takeInput: () => number[][];
  watching: (now: number) => boolean;
  interactive: (now: number) => boolean;
  close: () => void;
}

export interface PaneStreamDeps {
  capture: (target: string) => PaneSnapshot | null;
  relay: PaneRelay;
  write: (target: string, bytes: number[]) => void;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  log?: (msg: string) => void;
  clipboard?: PaneClipboardDeps;
}

export interface PaneClipboardDeps {
  list: () => string[] | null;
  read: (name: string) => string | null;
  push: (text: string) => Promise<unknown>;
  close?: () => void;
}

const HARD_DEADLINE_MS = PANE_LEASE_MS * 30;

export async function runPaneStream(
  target: string,
  deps: PaneStreamDeps,
): Promise<void> {
  let lastFrame: string | null = null;
  let lastPushAt = 0;
  let typingUntil = 0;
  const hardDeadline = deps.now() + HARD_DEADLINE_MS;
  const clip = deps.clipboard
    ? clipboardWatch(deps.clipboard, deps.now, deps.log)
    : null;
  clip?.maintain();

  for (;;) {
    const now = deps.now();
    if (now > hardDeadline) {
      deps.log?.(`[PANE] ${target}: hard deadline reached, stopping`);
      return;
    }
    if (!deps.relay.watching(now)) {
      deps.log?.(`[PANE] ${target}: no viewer is watching, stopping`);
      return;
    }

    const snap = deps.capture(target);
    if (!snap) {
      deps.relay.publishFrame({ screen: null, error: "pane is gone" });
      deps.log?.(`[PANE] ${target}: pane not found, stopping`);
      return;
    }

    const text = fitScreen(redactFrame(snap.frame, snap.cols));
    if (text !== lastFrame || deps.now() - lastPushAt >= PANE_HEARTBEAT_MS) {
      const sent = deps.relay.publishFrame({
        screen: {
          text,
          cols: snap.cols,
          rows: snap.rows,
          cursor_x: snap.cursorX,
          cursor_y: snap.cursorY,
        },
        error: null,
      });
      if (sent) {
        lastFrame = text;
        lastPushAt = deps.now();
      }
    }

    const runs = deps.relay.takeInput();
    if (runs.length) {
      clip?.arm();
      for (const bytes of runs) {
        const parts = splitLoneEscape(bytes);
        for (let r = 0; r < parts.length; r++) {
          if (r > 0) await deps.sleep(ESCAPE_GAP_MS);
          deps.write(target, parts[r]!);
        }
      }
      typingUntil = deps.now() + PANE_TYPING_WINDOW_MS;
      continue;
    }

    clip?.maintain();
    clip?.tick();
    await deps.sleep(
      deps.relay.interactive(deps.now()) || deps.now() < typingUntil
        ? PANE_TYPING_INTERVAL_MS
        : PANE_CAPTURE_INTERVAL_MS,
    );
  }
}

function wireBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text));
}

export function fitClipboard(text: string): string {
  let out = text;
  for (;;) {
    const bytes = Buffer.byteLength(out);
    const wire = wireBytes(out);
    if (
      bytes <= TERMINAL_MAX_CLIPBOARD_BYTES &&
      wire <= TERMINAL_MAX_SCREEN_BYTES
    )
      return out;
    const ratio = Math.min(
      TERMINAL_MAX_CLIPBOARD_BYTES / bytes,
      TERMINAL_MAX_SCREEN_BYTES / wire,
    );
    out = out.slice(0, Math.max(0, Math.floor(out.length * ratio) - 1));
    if (/[\ud800-\udbff]$/.test(out)) out = out.slice(0, -1);
  }
}

export function fitScreen(text: string): string {
  if (wireBytes(text) <= TERMINAL_MAX_SCREEN_BYTES) return text;
  let plain = text.replace(ESCAPE_RE, "");
  while (wireBytes(plain) > TERMINAL_MAX_SCREEN_BYTES) {
    const newline = plain.indexOf("\n");
    plain =
      newline < 0
        ? plain.slice(Math.ceil(plain.length / 2))
        : plain.slice(newline + 1);
  }
  return plain;
}

/** A server user option holding the set-clipboard value the bridge replaced. */
const CLIPBOARD_WAS = "@codecast-set-clipboard-was";

/** Between a lone Esc and the bytes after it: past the escape-sequence wait of the TUIs this serves. */
const ESCAPE_GAP_MS = 60;
// (Long enough for the Ink and crossterm TUIs the agents run on; an ncurses
// app waiting out its own ESCDELAY would need more.)

/**
 * Input split after every Esc that is followed by another Esc: the first is a
 * lone Esc key, the second starts the next key's sequence. Everything else
 * stays one write.
 */
export function splitLoneEscape(bytes: number[]): number[][] {
  const runs: number[][] = [];
  let start = 0;
  for (let i = 1; i < bytes.length; i++) {
    if (bytes[i] === 0x1b && bytes[i - 1] === 0x1b) {
      runs.push(bytes.slice(start, i));
      start = i;
    }
  }
  runs.push(bytes.slice(start));
  return runs;
}

/** The bridge's window: arm on input, poll inside it, offer each new buffer once. */
export function clipboardWatch(
  deps: PaneClipboardDeps,
  now: () => number,
  log?: (msg: string) => void,
) {
  let until = 0;
  let baseline = new Set<string>();
  let lastCheck = 0;
  // The buffers the last look found, or null while the bridge is off (a
  // terminal attached, tmux not answering). Kept fresh by maintain(), so a
  // keystroke reads it instead of calling tmux.
  let known: string[] | null = null;
  let lastMaintain = -Infinity;
  const list = (): string[] | null => {
    try {
      return deps.list();
    } catch {
      return null;
    }
  };
  return {
    /** Once per capture-loop pass; looks at tmux at most every PANE_CLIPBOARD_MAINTAIN_MS. */
    maintain() {
      if (now() - lastMaintain < PANE_CLIPBOARD_MAINTAIN_MS) return;
      lastMaintain = now();
      known = list();
      if (!known) until = 0;
    },
    arm() {
      // No baseline, no window: without one every old buffer would look new,
      // and an hours-old copy (a token) would be offered.
      if (!known) return;
      // The baseline is taken when a window OPENS, so a buffer made by the
      // first keystroke of a burst is still new to the rest of it.
      if (now() >= until) {
        baseline = new Set(known);
        lastCheck = now();
      }
      until = now() + PANE_CLIPBOARD_WINDOW_MS;
    },
    tick() {
      if (now() >= until || now() - lastCheck < PANE_CLIPBOARD_POLL_MS) return;
      lastCheck = now();
      const names = list();
      known = names;
      if (!names) {
        until = 0;
        return;
      }
      // A SET, not "the newest": a short-lived buffer gone since the window
      // opened would otherwise make an old one look new.
      const fresh = names.find((n) => !baseline.has(n));
      for (const n of names) baseline.add(n);
      if (!fresh) return;
      let text: string | null = null;
      try {
        text = deps.read(fresh);
      } catch {}
      if (!text) return;
      // Redact the whole text first: a cut made before it could split a
      // secret so the pattern no longer matches.
      const offer = fitClipboard(redactSecrets(text));
      log?.(`[PANE] offering a ${offer.length}-char tmux buffer to the viewer`);
      void deps.push(offer).catch(() => {});
    },
  };
}

/**
 * The clipboard bridge's tmux side for one pane, or null when it must stay
 * off. Buffers belong to a whole tmux server, so the bridge runs only for a
 * pane on its own server (macOS agent sessions, tmuxRoute.ts): on a shared
 * server a new buffer could be anyone's, another person's session on an agent
 * box included. Only tmux's own auto-named buffers (buffer0, buffer1, ...)
 * count; the daemon's paste buffers have other names.
 */
export function paneBufferReader(
  target: string,
): Pick<PaneClipboardDeps, "list" | "read" | "close"> | null {
  const session = targetSession(target);
  if (!session || !hasSessionServer(session)) return null;
  return clipboardBridge(session, (args) =>
    withTmuxSession(session, () => tmuxRun(args)),
  );
}

export type TmuxRunner = (args: string[]) => {
  status: number | null;
  stdout: string;
  stderr: string;
};

const bridges = new Map<string, { holders: number; previous: string | null }>();

export function clipboardBridge(
  session: string,
  tmux: TmuxRunner,
): Pick<PaneClipboardDeps, "list" | "read" | "close"> {
  let enabled = false;
  const disable = () => {
    if (!enabled) return;
    enabled = false;
    const bridge = bridges.get(session);
    if (!bridge || --bridge.holders > 0) return;
    bridges.delete(session);
    if (bridge.previous && bridge.previous !== "on") {
      tmux(["set-option", "-s", "set-clipboard", bridge.previous]);
      tmux(["set-option", "-su", CLIPBOARD_WAS]);
    }
  };
  const enable = (): boolean => {
    const clients = tmux([
      "list-clients",
      "-t",
      session,
      "-F",
      "#{client_name}",
    ]);
    if (clients.status !== 0 || clients.stdout.trim()) {
      disable();
      return false;
    }
    if (enabled) return true;
    let bridge = bridges.get(session);
    if (!bridge) {
      const marker = tmux(["show-options", "-sv", CLIPBOARD_WAS]);
      const current = tmux(["show-options", "-sv", "set-clipboard"]);
      const previous =
        marker.status === 0 && marker.stdout.trim()
          ? marker.stdout.trim()
          : current.status === 0
            ? current.stdout.trim()
            : null;
      if (previous && previous !== "on") {
        tmux(["set-option", "-s", CLIPBOARD_WAS, previous]);
        tmux(["set-option", "-s", "set-clipboard", "on"]);
      }
      bridge = { holders: 0, previous };
      bridges.set(session, bridge);
    }
    bridge.holders++;
    enabled = true;
    return true;
  };
  return {
    close: disable,
    list: () => {
      if (!enable()) return null;
      const r = tmux(["list-buffers", "-F", "#{buffer_name}"]);
      if (r.status !== 0) return r.stderr.includes("no buffers") ? [] : null;
      return r.stdout
        .split("\n")
        .map((l) => l.trim())
        .filter((n) => /^buffer\d+$/.test(n));
    },
    read: (name) => {
      if (!/^buffer\d+$/.test(name)) return null;
      const r = tmux(["show-buffer", "-b", name]);
      return r.status === 0 ? r.stdout : null;
    },
  };
}

function sessionInUse(session: string): boolean {
  if (bridges.has(session)) return true;
  for (const target of active.keys())
    if (targetSession(target) === session) return true;
  return false;
}

/**
 * Put back set-clipboard on every per-session server a stream left it on: a
 * daemon killed mid-stream never ran close(), and the server would keep
 * letting apps write the clipboard of whoever attaches later. Servers with a
 * live stream are left alone. Returns how many it restored.
 */
export function restoreStrandedClipboardBridges(
  servers: Array<{
    session: string;
    tmux: TmuxRunner;
  }> = sessionServerSockets().map((socket) => ({
    session: socket.slice(TMUX_SESSION_SOCKET_PREFIX.length),
    tmux: (args: string[]) => tmuxRun(["-L", socket, ...args]),
  })),
): number {
  let restored = 0;
  for (const { session, tmux } of servers) {
    if (!session || sessionInUse(session)) continue;
    const marker = tmux(["show-options", "-sv", CLIPBOARD_WAS]);
    const was = marker.status === 0 ? marker.stdout.trim() : "";
    if (!was) continue;
    tmux(["set-option", "-s", "set-clipboard", was]);
    tmux(["set-option", "-su", CLIPBOARD_WAS]);
    restored++;
  }
  return restored;
}

/** Colors (SGR) and the other escapes capture-pane -e emits, OSC 8 links included. */
const ESCAPE_RE =
  /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-_])/g;

/** Cells a row's text takes, counting anything past U+1100 as wide: an overcount only joins a row that did not wrap, never misses one that did. */
function cellWidth(text: string): number {
  let n = 0;
  for (const ch of text) n += ch.codePointAt(0)! >= 0x1100 ? 2 : 1;
  return n;
}

/**
 * A frame with every secret masked, row layout kept. capture-pane gives
 * screen rows, so a value longer than the pane is split across rows with a
 * newline, and a color change can split one inside a row; neither matches
 * redactSecrets. Each logical line (a row that fills the width runs on into
 * the next) is matched with its escapes stripped. A line that holds a secret
 * is rewritten as its redacted text, wrapped back into the same rows without
 * colors; every other row keeps its colors and still goes through
 * redactSecrets, which also covers a value inside an escape (a link's URL).
 */
export function redactFrame(frame: string, cols: number): string {
  const rows = frame.split("\n");
  const plain = rows.map((r) => r.replace(ESCAPE_RE, ""));
  const lines: Array<{ start: number; end: number; text: string }> = [];
  for (let start = 0, end = 0; start < rows.length; start = end) {
    end = start + 1;
    while (end < rows.length && cellWidth(plain[end - 1]!) >= cols) end++;
    lines.push({ start, end, text: plain.slice(start, end).join("") });
  }
  // Most ticks hold no secret: one pass over every line at once says so.
  const all = lines.map((l) => l.text).join("\n");
  if (redactSecrets(all) === all) return redactSecrets(frame);
  const out: string[] = [];
  for (const { start, end, text } of lines) {
    const redacted = redactSecrets(text);
    if (redacted === text) {
      for (let i = start; i < end; i++) out.push(redactSecrets(rows[i]!));
      continue;
    }
    const chars = [...redacted];
    for (let i = 0; i < end - start; i++)
      out.push(chars.slice(i * cols, (i + 1) * cols).join(""));
  }
  return out.join("\n");
}

/**
 * Read a pane's visible screen with its geometry and cursor, in ONE tmux call.
 *
 * Deliberately not `-J`: joining wrapped lines is right for scraping prose out
 * of a pane, and wrong here — a watcher wants the screen laid out in rows the
 * way tmux has it. `-e` keeps the colors.
 *
 * The metadata rides the same invocation (tmux takes `;`-separated commands) so
 * a 400ms loop spawns one process per tick instead of two. Separators must be
 * printable: tmux rewrites control characters in format output to "_".
 */
export function capturePane(target: string): PaneSnapshot | null {
  if (!isValidPaneTarget(target)) return null;
  // Managed sessions are addressed as session:window.pane everywhere else in
  // the daemon; accept a bare session name and resolve it the same way.
  const pane = target.includes(":") ? target : `${target}:0.0`;
  const r = tmuxRun([
    "display-message",
    "-p",
    "-t",
    pane,
    "-F",
    "#{pane_width}|#{pane_height}|#{cursor_x}|#{cursor_y}",
    ";",
    "capture-pane",
    "-p",
    "-e",
    "-t",
    pane,
  ]);
  if (r.status !== 0) return null;
  const nl = r.stdout.indexOf("\n");
  if (nl < 0) return null;
  const [cols, rows, cx, cy] = r.stdout
    .slice(0, nl)
    .split("|")
    .map((n) => parseInt(n, 10));
  if (!cols || !rows) return null;
  return {
    // capture-pane ends with a newline; keeping it would add a phantom row.
    frame: r.stdout.slice(nl + 1).replace(/\n$/, ""),
    cols,
    rows,
    cursorX: Number.isFinite(cx) ? cx : 0,
    cursorY: Number.isFinite(cy) ? cy : 0,
  };
}

/**
 * Type exact bytes into a pane.
 *
 * `send-keys -H` takes one hex BYTE per argument and delivers each verbatim —
 * no key-name lookup, no `-l` literal-versus-key ambiguity, no shell. That is
 * what this path needs, because terminal input is not text: Escape, Ctrl-C,
 * arrow keys and a pasted emoji are all byte sequences, and anything that
 * interprets them on the way through will eventually interpret one wrong. tmux
 * hands the pane's process what xterm produced, byte for byte.
 *
 * Worth knowing when a character seems to vanish: the pane's own program may
 * still discard it. A shell whose readline is running without a UTF-8 locale
 * drops multi-byte input at its own input layer, long after tmux delivered it
 * correctly — a pane environment problem, not a relay one.
 *
 * Long input is split because every byte is its own argv entry.
 */
export function writePane(target: string, bytes: number[]): boolean {
  if (!isValidPaneTarget(target) || bytes.length === 0) return false;
  const pane = target.includes(":") ? target : `${target}:0.0`;
  for (let i = 0; i < bytes.length; i += PANE_INPUT_CHUNK_BYTES) {
    const chunk = bytes.slice(i, i + PANE_INPUT_CHUNK_BYTES);
    const result = tmuxRun([
      "send-keys",
      "-t",
      pane,
      "-H",
      ...chunk.map((b) => (b & 0xff).toString(16).padStart(2, "0")),
    ]);
    if (result.status !== 0) return false;
  }
  return true;
}

const active = new Map<string, Promise<void>>();

export function isPaneStreaming(target: string): boolean {
  return active.has(target);
}

export function startPaneStream(
  target: string,
  deps: Omit<PaneStreamDeps, "capture" | "write" | "now" | "sleep"> &
    Partial<Pick<PaneStreamDeps, "capture" | "write" | "now" | "sleep">>,
): boolean {
  if (active.has(target)) {
    deps.log?.(`[PANE] ${target}: already streaming`);
    deps.relay.close();
    return false;
  }
  const full: PaneStreamDeps = {
    capture: deps.capture ?? capturePane,
    write: deps.write ?? writePane,
    relay: deps.relay,
    now: deps.now ?? (() => Date.now()),
    sleep: deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    log: deps.log,
    clipboard: deps.clipboard,
  };
  const run = runPaneStream(target, full)
    .catch((err) => {
      full.log?.(
        `[PANE] ${target}: stream error ${err instanceof Error ? err.message : String(err)}`,
      );
    })
    .finally(() => {
      active.delete(target);
      full.relay.close();
      try {
        full.clipboard?.close?.();
      } catch {}
    });
  active.set(target, run);
  return true;
}
