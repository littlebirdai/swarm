import type {
  PermissionMode,
  PermissionModeIo,
  PermissionModeStep,
} from "./daemon-commands/dependencies.js";

export const PERMISSION_MODES: ReadonlySet<string> = new Set([
  "default",
  "plan",
  "acceptEdits",
  "bypassPermissions",
  "dontAsk",
  "auto",
]);

// Claude Code paints the active permission mode in its composer footer
// ("⏵⏵ bypass permissions on (shift+tab to cycle)", "⏸ plan mode on",
// "⏸ manual mode on"). Which mode a shift+tab lands on is the TUI's own
// business: the order changed when auto mode arrived (2.1.x walks bypass →
// auto → manual → accept edits → plan), bypass is only in the cycle when the
// launch enabled it, and auto only where the account has it. So nothing here
// predicts a press; the footer is read back instead.
const PERMISSION_MODE_FOOTER: ReadonlyArray<readonly [RegExp, PermissionMode]> =
  [
    [/bypass permissions on/i, "bypassPermissions"],
    [/auto mode on/i, "auto"],
    [/accept edits on/i, "acceptEdits"],
    [/plan mode on/i, "plan"],
    [/manual mode on/i, "default"],
  ];

// The mode named in the pane's footer, or undefined when no mode line is
// painted (a fresh default-mode session shows none). Scans bottom-up so a
// footer scrolled into history never wins over the live one.
export function parsePermissionModeFooter(
  pane: string,
): PermissionMode | undefined {
  const lines = pane.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    for (const [re, mode] of PERMISSION_MODE_FOOTER)
      if (re.test(lines[i])) return mode;
  }
  return undefined;
}

const PERMISSION_MODE_LABEL: Record<PermissionMode, string> = {
  default: "default",
  plan: "plan mode",
  acceptEdits: "accept edits",
  bypassPermissions: "bypass permissions",
  dontAsk: "don't ask",
  auto: "auto mode",
};

// Press shift+tab and read where it landed. With a target, keep pressing until
// the footer names it; a full lap back to the starting mode means this launch
// does not offer the target, so stop there rather than leave the session on a
// random mode. A press the footer never reflects (a dialog has the keyboard)
// is reported, not retried.
export async function stepPermissionMode(
  io: PermissionModeIo,
  target?: PermissionMode,
  opts?: { settleMs?: number; pollMs?: number },
): Promise<PermissionModeStep> {
  const settleMs = opts?.settleMs ?? 1500;
  const pollMs = opts?.pollMs ?? 100;
  const sleep =
    io.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const start = (await io.readMode()) ?? "default";
  if (target && start === target) return { mode: start, presses: 0 };
  let before = start;
  const maxPresses = target ? PERMISSION_MODE_FOOTER.length + 1 : 1;
  for (let presses = 1; presses <= maxPresses; presses++) {
    await io.press();
    let after: PermissionMode | undefined;
    const deadline = Date.now() + settleMs;
    for (;;) {
      after = await io.readMode();
      if (after !== undefined && after !== before) break;
      if (Date.now() >= deadline) break;
      await sleep(pollMs);
    }
    if (after === undefined || after === before) {
      return {
        error:
          "The session did not change mode; a dialog may have the keyboard",
      };
    }
    if (!target || after === target) return { mode: after, presses };
    if (after === start)
      return {
        error: `${PERMISSION_MODE_LABEL[target]} is not in this session's shift+tab cycle`,
      };
    before = after;
  }
  return {
    error: `${PERMISSION_MODE_LABEL[target!]} not reached after ${maxPresses} presses`,
  };
}
