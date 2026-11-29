import * as fs from "node:fs";
import * as path from "node:path";
import { mapLimit } from "@codecast/async";
import type {
  HookClaimEntry,
  HookClaimFileEntry,
  ProcessIdentityDeps,
  ProcessIdentityResult,
} from "./types";

const HOOK_CLAIM_MAX_AGE_MS = 2 * 24 * 60 * 60 * 1000;
const REGISTRY_PRUNE_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const TMUX_ONE_SHOT_VERBS = new Set([
  "has-session",
  "show-options",
  "set-option",
  "capture-pane",
  "send-keys",
  "list-panes",
  "list-sessions",
  "list-windows",
  "list-clients",
  "display-message",
  "kill-session",
  "kill-window",
  "kill-pane",
  "select-pane",
  "select-window",
  "resize-window",
  "resize-pane",
  "respawn-pane",
  "rename-session",
  "rename-window",
  "paste-buffer",
  "load-buffer",
  "set-buffer",
  "delete-buffer",
  "clear-history",
  "show-environment",
  "set-environment",
  "set-hook",
  "show-hooks",
  "refresh-client",
]);

const TMUX_VALUE_OPTIONS = new Set(["-S", "-L", "-f", "-c", "-T"]);

export function orphanedTmuxClientPids(
  psLines: string[],
  orphanParentPid = 1,
): Array<{ pid: number; args: string }> {
  const out: Array<{ pid: number; args: string }> = [];
  for (const line of psLines) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    if (parseInt(m[2], 10) !== orphanParentPid) continue;
    const argv = m[3].trim().split(/\s+/);
    if (path.basename(argv[0]) !== "tmux") continue;
    let verb: string | undefined;
    for (let i = 1; i < argv.length; i++) {
      if (argv[i].startsWith("-")) {
        if (TMUX_VALUE_OPTIONS.has(argv[i])) i++;
        continue;
      }
      verb = argv[i];
      break;
    }
    if (verb && TMUX_ONE_SHOT_VERBS.has(verb))
      out.push({ pid: parseInt(m[1], 10), args: m[3].trim() });
  }
  return out;
}

export function sessionProcessGrepToken(
  agentType: string,
  claudePattern: string,
  resolveBinary?: (agentType: string) => string,
): string {
  if (
    agentType === "codex" ||
    agentType === "gemini" ||
    agentType === "grok" ||
    agentType === "antigravity"
  )
    return resolveBinary
      ? resolveBinary(agentType)
      : agentType === "antigravity"
        ? "agy"
        : agentType;
  if (agentType === "muse") return "muse-bin";
  if (agentType === "pi") return "pi-coding-agent";
  return claudePattern;
}

export function processLookupAllowsCwdFallback(agentType: string): boolean {
  return agentType !== "codex";
}

export function isHookRegistration(reg: unknown): boolean {
  return (
    !!reg &&
    typeof reg === "object" &&
    typeof (reg as { term?: unknown }).term === "string" &&
    (reg as { src?: unknown }).src !== "daemon"
  );
}

export async function indexHookClaims(
  dir: string,
  previous: Map<string, HookClaimFileEntry>,
  nowMs = Date.now(),
): Promise<{
  files: Map<string, HookClaimFileEntry>;
  byPid: Map<number, HookClaimEntry[]>;
  pruned: number;
}> {
  const files = new Map<string, HookClaimFileEntry>();
  const byPid = new Map<number, HookClaimEntry[]>();
  const cutoffMs = nowMs - HOOK_CLAIM_MAX_AGE_MS;
  const pruneMs = nowMs - REGISTRY_PRUNE_AGE_MS;
  let pruned = 0;
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return { files, byPid, pruned };
  }
  await mapLimit(names, 16, async (file) => {
    if (!file.endsWith(".json")) return;
    const full = path.join(dir, file);
    try {
      const mtimeMs = (await fs.promises.stat(full)).mtimeMs;
      if (mtimeMs < pruneMs) {
        await fs.promises.unlink(full).then(
          () => {
            pruned++;
          },
          () => {},
        );
        return;
      }
      if (mtimeMs < cutoffMs) return;
      let entry = previous.get(file);
      if (!entry || entry.mtimeMs !== mtimeMs) {
        const reg = JSON.parse(await fs.promises.readFile(full, "utf-8"));
        entry = { mtimeMs, pid: null, claim: null };
        if (
          isHookRegistration(reg) &&
          typeof reg.pid === "number" &&
          typeof reg.ts === "number"
        ) {
          entry.pid = reg.pid;
          entry.claim = {
            sessionId: file.slice(0, -5),
            ts: reg.ts,
            ...(typeof reg.launch_token === "string" && reg.launch_token
              ? { launchToken: reg.launch_token }
              : {}),
          };
        }
      }
      files.set(file, entry);
      if (entry.pid !== null && entry.claim) {
        const list = byPid.get(entry.pid) ?? [];
        list.push(entry.claim);
        byPid.set(entry.pid, list);
      }
    } catch {}
  });
  return { files, byPid, pruned };
}

function defaultArgvSessionId(argv: string): string | null {
  const m = argv.match(/(?:--resume|--session-id)\s+([a-f0-9-]{8,})/i);
  return m ? m[1] : null;
}

function defaultProcessStartSecFromEtime(
  etime: string,
  sampledAtMs: number,
): number | null {
  const trimmed = etime.trim();
  if (!trimmed) return null;
  const dash = trimmed.indexOf("-");
  const days = dash === -1 ? 0 : parseInt(trimmed.slice(0, dash), 10);
  const rest = dash === -1 ? trimmed : trimmed.slice(dash + 1);
  const parts = rest.split(":").map((part) => parseInt(part, 10));
  if (Number.isNaN(days) || parts.some(Number.isNaN)) return null;
  let secs = days * 86_400;
  if (parts.length === 2) secs += parts[0]! * 60 + parts[1]!;
  else if (parts.length === 3)
    secs += parts[0]! * 3600 + parts[1]! * 60 + parts[2]!;
  else return null;
  return Math.floor(sampledAtMs / 1000) - secs;
}

export function describeProcessIdentity(
  pid: number,
  deps: ProcessIdentityDeps,
): Promise<ProcessIdentityResult> {
  return describeProcessIdentityWithParsers(pid, deps);
}

export async function describeProcessIdentityWithParsers(
  pid: number,
  deps: ProcessIdentityDeps,
  parsers: {
    argvSessionId?: (argv: string) => string | null;
    processStartSecFromEtime?: (
      etime: string,
      sampledAtMs: number,
    ) => number | null;
  } = {},
): Promise<ProcessIdentityResult> {
  let etime = "";
  let argv = "";
  let processStartSec: number | null = null;
  try {
    const { stdout } = await deps.exec(
      `ps -o etime=,command= -p ${pid} 2>/dev/null`,
    );
    const sampledAtMs = deps.now();
    const line = stdout.trim();
    const sp = line.indexOf(" ");
    etime = sp === -1 ? line : line.slice(0, sp);
    argv = sp === -1 ? "" : line.slice(sp + 1).trim();
    processStartSec = (
      parsers.processStartSecFromEtime ?? defaultProcessStartSecFromEtime
    )(etime, sampledAtMs);
  } catch {}
  return {
    argvId: (parsers.argvSessionId ?? defaultArgvSessionId)(argv),
    claims: await deps.claims(pid),
    processStartSec,
  };
}
