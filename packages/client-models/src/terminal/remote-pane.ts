import { api } from "@codecast/convex/convex/_generated/api";
import {
  PANE_RENEW_MS,
  PANE_STREAMER_STALE_MS,
  bytesToHex,
} from "@codecast/daemon/terminalStream";
import {
  createRelayClient,
  TERMINAL_CAPABILITIES,
  type RelayClientOptions,
} from "@codecast/relay-client";
import {
  nextTerminalStream,
  TERMINAL_MAX_INPUT_BYTES,
  terminalAcceptsInput,
  type TerminalStreamEvent,
  type TerminalStreamState,
} from "@codecast/relay-contract";

type Mutation = (reference: any, args: any) => Promise<any>;

export interface RemotePaneSource {
  convex: { mutation: Mutation };
  deviceId: string;
  target: string;
  conversationId?: string;
  WebSocket?: RelayClientOptions["WebSocket"];
}

export interface RemotePaneFrame {
  frame: string | null;
  cols: number;
  rows: number;
  cursor_x: number;
  cursor_y: number;
  seq: number;
  error: null;
  streamer_seen_at: number;
}

export interface RemotePaneHandlers {
  onFrame: (f: RemotePaneFrame) => void;
  onError: (message: string) => void;
  onClipboard?: (text: string) => void;
  onState?: (state: TerminalStreamState, canType: boolean) => void;
}

export interface RemotePaneConnection {
  write: (data: string, onQueued?: () => void) => void;
  setInteractive: (on: boolean) => void;
  close: () => void;
}

type ViewerGrant =
  | {
      status: "ok";
      url: string;
      token: string;
      hub: string;
      publish: string[];
      omitted: [];
    }
  | { status: "denied"; omitted: { id: string; reason: "inaccessible" }[] }
  | { status: "unauthenticated" | "unavailable" | "rate_limited" };

const INPUT_COALESCE_MS = 40;
const STALE_CHECK_MS = 1_000;

export const REMOTE_PANE_ERRORS = {
  unknownDevice:
    "this machine isn't registered to your account, and no session you own runs there",
  unavailable: "the terminal relay is not available",
  readOnly: "you can watch this pane but not type in it",
  notConnected: "not connected to that machine — nothing was typed",
  notSent: "could not send keystrokes — nothing was typed",
} as const;

export function connectRemotePane(
  src: RemotePaneSource,
  handlers: RemotePaneHandlers,
): RemotePaneConnection {
  const args = {
    device_id: src.deviceId,
    target: src.target,
    ...(src.conversationId
      ? { conversation_id: src.conversationId as any }
      : {}),
  };
  const streamId = crypto.randomUUID();
  let state: TerminalStreamState = "idle";
  let stopped = false;
  let interactive = false;
  let canType = false;
  let hub: { kind: "terminal"; id: string } | null = null;
  let client: ReturnType<typeof createRelayClient> | null = null;
  let unsubscribe: (() => void) | null = null;
  let lastFrameAt = Date.now();
  let lastScreen: string | null = null;
  let frameCount = 0;
  let inputSeq = 0;
  let firstGrant: ViewerGrant | null = null;

  const report = (message: string) => {
    if (!stopped) handlers.onError(message);
  };

  const setCanType = (next: boolean) => {
    if (next === canType) return;
    canType = next;
    if (!stopped) handlers.onState?.(state, canType);
  };

  const mint = async (): Promise<ViewerGrant> =>
    src.convex.mutation(api.terminalStream.mintTerminalViewer, args);

  const wake = () => {
    void src.convex
      .mutation(api.terminalStream.wakePane, args)
      .then((res: { ok: boolean; reason?: string } | null) => {
        if (!res || res.ok) return;
        if (res.reason === "rate-limited") {
          report(REMOTE_PANE_ERRORS.unavailable);
          return;
        }
        report(REMOTE_PANE_ERRORS.unknownDevice);
        dispatch("denied");
      })
      .catch((err: unknown) =>
        report(
          err instanceof Error ? err.message : REMOTE_PANE_ERRORS.unavailable,
        ),
      );
  };

  const watch = () => {
    if (!client || !hub || stopped) return;
    client.publish({
      v: 1,
      type: "terminal_watch",
      hub,
      interactive,
      stream_id: streamId,
    });
  };

  function dispatch(event: TerminalStreamEvent) {
    const result = nextTerminalStream(state, event);
    const changed = result.state !== state;
    state = result.state;
    for (const effect of result.effects) {
      if (effect === "wake") wake();
      else watch();
    }
    if (changed) handlers.onState?.(state, canType);
    if (state === "stopped") teardown();
  }

  const onSignal = (signal: any) => {
    if (stopped) return;
    if (signal.type === "terminal_clipboard") {
      handlers.onClipboard?.(signal.text);
      return;
    }
    if (signal.type !== "terminal_frame") return;
    lastFrameAt = Date.now();
    dispatch("frame");
    if (signal.error !== null) {
      report(signal.error);
      return;
    }
    const { text, cols, rows, cursor_x, cursor_y } = signal.screen;
    const screen = JSON.stringify([text, cols, rows, cursor_x, cursor_y]);
    handlers.onFrame({
      frame: screen === lastScreen ? null : text,
      cols,
      rows,
      cursor_x,
      cursor_y,
      seq: ++frameCount,
      error: null,
      streamer_seen_at: lastFrameAt,
    });
    lastScreen = screen;
  };

  const start = async () => {
    let grant: ViewerGrant;
    try {
      grant = await mint();
    } catch (err) {
      report(
        err instanceof Error ? err.message : REMOTE_PANE_ERRORS.unavailable,
      );
      dispatch("denied");
      return;
    }
    if (stopped) return;
    if (grant.status !== "ok") {
      report(
        grant.status === "denied"
          ? REMOTE_PANE_ERRORS.unknownDevice
          : REMOTE_PANE_ERRORS.unavailable,
      );
      dispatch("denied");
      return;
    }
    firstGrant = grant;
    hub = { kind: "terminal", id: grant.hub };
    canType = grant.publish.includes("terminal_input");
    const paneHub = hub;
    client = createRelayClient({
      capabilities: [...TERMINAL_CAPABILITIES],
      WebSocket: src.WebSocket ?? (globalThis.WebSocket as any),
      now: () => performance.now(),
      setTimer(callback, delayMs) {
        const timer = setTimeout(callback, delayMs);
        return () => clearTimeout(timer);
      },
      random: Math.random,
      async getToken() {
        const next = firstGrant ?? (await mint());
        firstGrant = null;
        if (next.status === "ok" && next.hub !== paneHub.id)
          return {
            status: "denied",
            omitted: [
              { id: paneHub.id, kind: "terminal", reason: "inaccessible" },
            ],
          };
        if (next.status === "ok") {
          setCanType(next.publish.includes("terminal_input"));
          return {
            status: "ok",
            url: next.url,
            token: next.token,
            omitted: [],
          };
        }
        if (next.status === "denied")
          return {
            status: "denied",
            omitted: [
              { id: paneHub.id, kind: "terminal", reason: "inaccessible" },
            ],
          };
        return { status: next.status };
      },
      onStatus(_hub, status) {
        if (status === "ready") dispatch("relay_ready");
        else if (status === "denied") {
          report(REMOTE_PANE_ERRORS.unknownDevice);
          dispatch("denied");
        } else if (status === "unavailable") dispatch("relay_lost");
      },
    });
    unsubscribe = client.subscribe(paneHub, (event) => {
      if (event.type === "signal") onSignal(event.signal);
    });
    dispatch("start");
  };

  void start();

  const heartbeat = setInterval(watch, PANE_RENEW_MS);
  const staleCheck = setInterval(() => {
    if (
      (state === "subscribing" ||
        state === "streaming" ||
        state === "reconnecting") &&
      Date.now() - lastFrameAt > PANE_STREAMER_STALE_MS
    ) {
      lastFrameAt = Date.now();
      dispatch("stale");
    }
  }, STALE_CHECK_MS);

  let outbox = "";
  let outboxQueued: Array<() => void> = [];
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  const flush = () => {
    flushTimer = null;
    if (stopped || !outbox) return;
    const bytes = new Uint8Array(outbox.length);
    for (let i = 0; i < outbox.length; i++)
      bytes[i] = outbox.charCodeAt(i) & 0xff;
    outbox = "";
    const queued = outboxQueued;
    outboxQueued = [];
    if (!canType) {
      report(REMOTE_PANE_ERRORS.readOnly);
      return;
    }
    if (!client || !hub || !terminalAcceptsInput(state)) {
      report(REMOTE_PANE_ERRORS.notConnected);
      return;
    }
    for (let at = 0; at < bytes.length; at += TERMINAL_MAX_INPUT_BYTES) {
      const sent = client.publish({
        v: 1,
        type: "terminal_input",
        hub,
        stream_id: streamId,
        input_seq: ++inputSeq,
        data: bytesToHex(bytes.subarray(at, at + TERMINAL_MAX_INPUT_BYTES)),
      });
      if (sent !== true) {
        report(REMOTE_PANE_ERRORS.notSent);
        return;
      }
    }
    for (const callback of queued) callback();
  };

  function teardown() {
    if (stopped) return;
    stopped = true;
    clearInterval(heartbeat);
    clearInterval(staleCheck);
    if (flushTimer) clearTimeout(flushTimer);
    unsubscribe?.();
    client?.close();
  }

  return {
    write: (data, onQueued) => {
      if (stopped || !data) return;
      outbox += data;
      if (onQueued) outboxQueued.push(onQueued);
      if (!flushTimer) flushTimer = setTimeout(flush, INPUT_COALESCE_MS);
    },
    setInteractive: (on) => {
      if (stopped || on === interactive) return;
      interactive = on;
      watch();
    },
    close: () => {
      if (state !== "stopped") dispatch("close");
      teardown();
    },
  };
}

/**
 * Turn one captured screen into bytes xterm can write.
 *
 * Repaint in place rather than clear-then-draw: home the cursor, overwrite each
 * row and erase its tail, then erase everything below. A `\x1b[2J` between
 * frames flickers, and a clear-scrollback would fight the container's scroll
 * position on every tick.
 *
 * The attribute reset before each erase matters — `\x1b[K` clears using the
 * CURRENT background, so a row ending inside a colored span would smear that
 * color across the rest of the line.
 */
export function frameToBytes(
  frame: string,
  cursor?: { x: number; y: number } | null,
): string {
  const lines = frame.split("\n");
  let out = "\x1b[H";
  for (let i = 0; i < lines.length; i++) {
    out += lines[i] + "\x1b[0m\x1b[K";
    // No newline after the last row: on a full-height screen that would scroll
    // the buffer by one and walk the whole view up over time.
    if (i < lines.length - 1) out += "\r\n";
  }
  out += "\x1b[J";
  if (cursor) out += `\x1b[${cursor.y + 1};${cursor.x + 1}H`;
  return out;
}
