import { RELAY_MAX_FRAME_BYTES, RELAY_MAX_TERMINAL_FRAME_BYTES } from "./read";

export const TERMINAL_MAX_SCREEN_BYTES = 120_000;
export const TERMINAL_MAX_CLIPBOARD_BYTES = 64_000;
export const TERMINAL_MAX_INPUT_BYTES = 4096;
export const TERMINAL_MAX_INPUT_WIRE_BYTES = 12_288;
export const TERMINAL_MAX_PENDING_INPUTS = 64;
export const TERMINAL_MAX_INPUT_STREAMS = 64;
export const RELAY_SERVER_ENVELOPE_BYTES = 1024;

export const TERMINAL_RUNGS = [
  "view",
  "suggest",
  "drive",
  "type",
  "owner",
] as const;
export type TerminalRung = (typeof TERMINAL_RUNGS)[number];
export type TerminalViewerSignal = "terminal_watch" | "terminal_input";

export function terminalViewerPublish(
  rung: TerminalRung,
): TerminalViewerSignal[] {
  switch (rung) {
    case "type":
    case "owner":
      return ["terminal_watch", "terminal_input"];
    case "view":
    case "suggest":
    case "drive":
      return ["terminal_watch"];
  }
}

export function relayFrameLimit(type: string): number {
  switch (type) {
    case "terminal_frame":
    case "terminal_clipboard":
      return RELAY_MAX_TERMINAL_FRAME_BYTES;
    case "terminal_input":
      return TERMINAL_MAX_INPUT_WIRE_BYTES;
    default:
      return RELAY_MAX_FRAME_BYTES;
  }
}

export const TERMINAL_STREAM_STATES = [
  "idle",
  "subscribing",
  "streaming",
  "reconnecting",
  "stopped",
] as const;
export type TerminalStreamState = (typeof TERMINAL_STREAM_STATES)[number];

export const TERMINAL_STREAM_EVENTS = [
  "start",
  "relay_ready",
  "relay_lost",
  "frame",
  "stale",
  "denied",
  "close",
] as const;
export type TerminalStreamEvent = (typeof TERMINAL_STREAM_EVENTS)[number];

export type TerminalStreamEffect = "wake" | "watch";

const TRANSITIONS: Record<
  TerminalStreamState,
  Record<TerminalStreamEvent, TerminalStreamState>
> = {
  idle: {
    start: "subscribing",
    relay_ready: "idle",
    relay_lost: "idle",
    frame: "idle",
    stale: "idle",
    denied: "stopped",
    close: "stopped",
  },
  subscribing: {
    start: "subscribing",
    relay_ready: "subscribing",
    relay_lost: "reconnecting",
    frame: "streaming",
    stale: "subscribing",
    denied: "stopped",
    close: "stopped",
  },
  streaming: {
    start: "streaming",
    relay_ready: "streaming",
    relay_lost: "reconnecting",
    frame: "streaming",
    stale: "reconnecting",
    denied: "stopped",
    close: "stopped",
  },
  reconnecting: {
    start: "reconnecting",
    relay_ready: "subscribing",
    relay_lost: "reconnecting",
    frame: "streaming",
    stale: "reconnecting",
    denied: "stopped",
    close: "stopped",
  },
  stopped: {
    start: "stopped",
    relay_ready: "stopped",
    relay_lost: "stopped",
    frame: "stopped",
    stale: "stopped",
    denied: "stopped",
    close: "stopped",
  },
};

export function nextTerminalStream(
  state: TerminalStreamState,
  event: TerminalStreamEvent,
): { state: TerminalStreamState; effects: TerminalStreamEffect[] } {
  const next = TRANSITIONS[state][event];
  const effects: TerminalStreamEffect[] = [];
  if (
    next !== "stopped" &&
    ((event === "stale" && state !== "idle") ||
      (event === "start" && state === "idle"))
  )
    effects.push("wake");
  if (
    (next === "subscribing" || next === "streaming") &&
    (event === "relay_ready" || (event === "start" && state === "idle"))
  )
    effects.push("watch");
  return { state: next, effects };
}

export function terminalAcceptsInput(state: TerminalStreamState): boolean {
  return state === "streaming";
}

export class TerminalInputLedger {
  readonly #seen = new Map<string, number>();
  readonly #capacity: number;

  constructor(capacity = TERMINAL_MAX_INPUT_STREAMS) {
    this.#capacity = Math.max(1, capacity);
  }

  accept(source: string, stream: string, seq: number): boolean {
    if (!Number.isSafeInteger(seq) || seq < 1) return false;
    const key = `${source}\n${stream}`;
    const last = this.#seen.get(key);
    if (last !== undefined && seq <= last) return false;
    this.#seen.delete(key);
    this.#seen.set(key, seq);
    if (this.#seen.size > this.#capacity) {
      const oldest = this.#seen.keys().next().value;
      if (oldest !== undefined) this.#seen.delete(oldest);
    }
    return true;
  }
}

export class TerminalWatchLease {
  #until: number;
  #interactiveUntil = 0;
  readonly #leaseMs: number;
  readonly #interactiveMs: number;

  constructor(now: number, leaseMs: number, interactiveMs: number) {
    this.#until = now + leaseMs;
    this.#leaseMs = leaseMs;
    this.#interactiveMs = interactiveMs;
  }

  renew(now: number, interactive: boolean): void {
    this.#until = Math.max(this.#until, now + this.#leaseMs);
    if (interactive)
      this.#interactiveUntil = Math.max(
        this.#interactiveUntil,
        now + this.#interactiveMs,
      );
  }

  live(now: number): boolean {
    return now < this.#until;
  }

  interactive(now: number): boolean {
    return this.live(now) && now < this.#interactiveUntil;
  }
}
