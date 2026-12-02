import { unreachableTerminalHoldReason } from "@codecast/sessions/deliveryHold";
import { formatDuration } from "@codecast/time";

// A live agent whose terminal has no way for the daemon to type into it (any
// terminal outside daemon.ts INJECTABLE_TERMINALS, such as a plain Alacritty
// window; a Ghostty or Orca the daemon cannot reach). No retry can reach it, and the agent is the
// person's own process, so the message is held with a reason the sender sees,
// never counted as a failed attempt. It goes out once the terminal can be
// typed into, or the process exits and the next attempt resumes it in tmux.
export const TERMINAL_HOLD_RECHECK_MS = 60_000;

export class TerminalHoldError extends Error {
  readonly holdReason: string;
  readonly recheckMs = TERMINAL_HOLD_RECHECK_MS;
  constructor(
    readonly terminalLabel: string,
    hint?: string | null,
  ) {
    const reason = unreachableTerminalHoldReason(terminalLabel, hint);
    super(reason);
    this.holdReason = reason;
  }
}

export class RunLimitHoldError extends Error {
  readonly holdReason: string;
  readonly recheckMs = TERMINAL_HOLD_RECHECK_MS;
  constructor(maxRunMinutes: number, minutesLeft: number) {
    const reason = `this host reaches its ${formatDuration(maxRunMinutes * 60_000)} run limit in ${minutesLeft} min; held until it restarts`;
    super(reason);
    this.holdReason = reason;
  }
}
