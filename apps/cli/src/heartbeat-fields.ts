import {
  workerHealthFields,
  type WorkerHealthFields,
} from "@codecast/machines/worker-health";
import {
  SNIPPET_CATALOG,
  type DeviceSnippetSettings,
} from "@codecast/snippets/snippets";
import { machineSettingValues } from "@codecast/agent-clients/harnessHooks";
import { EXITED_AGENT_SHELLS, REAP_FIELD_SEP } from "./orphan-reap-policy.js";
import { daemonStartedAt, loopFreezes } from "./loop-freeze-probe.js";
import { snapshotProcessTableAsync } from "./processTable.js";
import { isLocalOnlyDaemon } from "./processLineage.js";
import { formatHarnessChange, type HarnessChange } from "./harness.js";
import {
  liveClaudeSessions,
  reconcileLiveClaudeSessions,
  unstampedClaudeHolders,
  type LiveClaudeSession,
} from "./ccLiveGate.js";
import { checkForUpdates, isDevMode } from "./update.js";
import { daemonWorkerHealth } from "./workers/bridge.js";
import { type BootPacingTier } from "./bootPacing.js";
import type { MachineSettingValues } from "@codecast/agent-clients/harnessHooks";
import { type Config } from "./config/types.js";
import type { LoopFreezeSummary } from "./loopFreezeState.js";
import { log } from "./daemon-log.js";
import { heartbeatHost } from "./heartbeat-host.js";

// Backend outage clock behind the self-heal restart. It must count only time the
// backend was unreachable while the machine was AWAKE. A closed lid on battery
// yields short maintenance wakes with no network: each one fails the heartbeat
// and starts the clock, and the first real wake then reads "recovered after
// 1701s down" and restarts a healthy daemon (2026-08-16, mid-delivery). A
// suspend therefore clears the clock; a still-dead backend after wake restarts
// it from the wake, and the 3-minute threshold applies from there. An event
// loop stall clears it for the same reason: the daemon was not polling, so
// the window is not a stuck connection, and restarting into the boot that
// stalled only repeats the stall (2026-09-15: two self-heal restarts in 33
// minutes, each one re-freezing on watcher setup).
export class BackendOutageClock {
  private downSince = 0;
  markFailure(now = Date.now()): void {
    if (this.downSince === 0) this.downSince = now;
  }
  /** Length of the outage that just ended, in ms; 0 when there was none. */
  markSuccess(now = Date.now()): number {
    if (this.downSince === 0) return 0;
    const downFor = now - this.downSince;
    this.downSince = 0;
    return downFor;
  }
  /** The daemon was not running for part of the window — asleep, or its
   *  event loop frozen — so the outage it was measuring is not evidence of
   *  a stuck connection. A restart on a frozen loop is what turned a boot
   *  freeze into a restart loop (2026-09-15): every self-heal re-ran the
   *  boot that froze, and each freeze read as another outage. */
  noteGap(): void {
    this.downSince = 0;
  }
}

export const backendOutage = new BackendOutageClock();

// Sync-backlog fields published on every heartbeat so the web can show a
// "sync stalled" warning while the daemon is still alive (fresh heartbeat but
// data isn't flowing). Reads the live retry queue, not the persisted state
// snapshot (which only refreshes inside the retry executor).
/** The freeze numbers a heartbeat carries, rounded here rather than only in the
 * server's projection. The server rewrites the devices row whenever any
 * heartbeat field changed, and every viewer's roster re-renders with it, so a
 * raw millisecond value would churn the roster on every 30s beat while the
 * rendered number stayed the same. Exported for tests. */
export function freezeBeatFields(freeze: LoopFreezeSummary): {
  loop_freeze_ms: number;
  loop_freeze_1h_ms: number;
  loop_freeze_max_ms: number;
  loop_freeze_top: string;
} {
  return {
    loop_freeze_ms: freeze.recentMs,
    loop_freeze_1h_ms: Math.round(freeze.hourMs / 5_000) * 5_000,
    loop_freeze_max_ms: Math.round(freeze.hourMaxMs / 1_000) * 1_000,
    loop_freeze_top: freeze.top,
  };
}

export async function syncHealthFields(): Promise<
  WorkerHealthFields & {
    pending_sync_count: number;
    oldest_pending_ms: number;
    pending_sync_messages: number;
    pending_sync_conversations: number;
    sync_no_progress_ms: number;
    daemon_started_at: number;
    loop_freeze_ms: number;
    loop_freeze_1h_ms: number;
    loop_freeze_max_ms: number;
    loop_freeze_top: string;
    boot_pacing_tier: BootPacingTier;
    boot_pacing_reason: string;
  }
> {
  const { readStuckSyncs } = await import("./syncHealth.js");
  const health = heartbeatHost().retryQueueRef()?.getHealth(readStuckSyncs());
  return {
    ...workerHealthFields(
      daemonWorkerHealth().pool,
      daemonWorkerHealth().probe,
    ),
    pending_sync_count: health?.pending ?? 0,
    oldest_pending_ms: health?.oldestPendingMs ?? 0,
    pending_sync_messages: health?.messages ?? 0,
    pending_sync_conversations: health?.conversations ?? 0,
    sync_no_progress_ms: health?.noProgressMs ?? 0,
    // Boot time and the loop freeze budget: the web reads these as "restarted,
    // catching up" and "under load" (see LoopFreezeLedger).
    daemon_started_at: daemonStartedAt,
    ...freezeBeatFields(loopFreezes.summary()),
    // How hard this boot was allowed to push (bootPacing.ts).
    boot_pacing_tier: heartbeatHost().bootPacing().tier,
    boot_pacing_reason: heartbeatHost().bootPacing().reason,
  };
}

// The pane's foreground command, the tmux session name, the agent type stamp,
// and the per-session Claude account stamp — everything the gate needs to
// rebuild itself from tmux alone, including for panes a previous daemon
// started. The command comes first and the stamps last so a session name that
// contains the separator still parses. Built on call because REAP_FIELD_SEP is
// declared further down the module.
function ccGateListFormat(): string {
  return `#{pane_current_command}${REAP_FIELD_SEP}#{session_name}${REAP_FIELD_SEP}#{@codecast_agent_type}${REAP_FIELD_SEP}#{@codecast_cc_account}`;
}

/** Parse `tmux list-sessions -F ccGateListFormat()` into the claude panes.
 *  A pane sitting at a login shell holds no credential: the agent exited, or
 *  never started (a launch line mangled by an interactive shell prompt left
 *  ~100 such panes on one host, each counted as a live claude, and the gate
 *  deferred the token refresh for a week). The reaper judges the same shape
 *  with paneAgentExited, but it never kills a pane it cannot name, so the gate
 *  must judge liveness itself. A tmux too old to expand `#{@opt}` hands the
 *  placeholder back verbatim and an unset option expands to nothing; both read
 *  as "not stamped", so such a row is skipped rather than misattributed to the
 *  keychain login. */
export function parseLiveClaudeSessions(stdout: string): LiveClaudeSession[] {
  const out: LiveClaudeSession[] = [];
  for (const row of stdout.split("\n")) {
    const parts = row.split(REAP_FIELD_SEP);
    if (parts.length < 4) continue;
    const expanded = (v: string) => (v.includes("#{") ? "" : v.trim());
    const command = expanded(parts.shift()!).replace(/^-/, "");
    if (EXITED_AGENT_SHELLS.has(command)) continue;
    const account = expanded(parts.pop()!);
    const agentType = expanded(parts.pop()!);
    const name = parts.join(REAP_FIELD_SEP).trim();
    if (!name || agentType !== "claude") continue;
    out.push({ id: name, ...(account ? { account } : {}) });
  }
  return out;
}

/** Reconcile the gate against the live tmux pane list.
 *
 *  A tmux that could not be reached is not evidence of an empty machine, so the
 *  gate is left as it stands — except when tmux says it has no server at all,
 *  which IS that evidence and is what opens the gate after a reboot. */
//
//  A claude started by hand holds the keychain login without any stamp, so the
//  process table is read too (unstampedClaudeHolders). A `ps` that failed is
//  not evidence either: the hand-started holders already in the gate stay.
export async function reconcileLiveClaudeGate(): Promise<void> {
  let stdout: string;
  try {
    ({ stdout } = await heartbeatHost().tmuxExec(
      [
        "list-panes",
        "-a",
        "-F",
        `#{pane_pid}${REAP_FIELD_SEP}${ccGateListFormat()}`,
      ],
      { timeout: 5000 },
    ));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/no server running|no such file or directory/i.test(msg)) return;
    stdout = "";
  }
  const alive: LiveClaudeSession[] = [];
  const stampedPanePids = new Set<number>();
  for (const row of stdout.split("\n")) {
    const [pid, ...rest] = row.split(REAP_FIELD_SEP);
    const stamped = parseLiveClaudeSessions(rest.join(REAP_FIELD_SEP));
    if (stamped.length === 0) continue;
    stampedPanePids.add(Number(pid));
    alive.push(...stamped);
  }
  if (!isLocalOnlyDaemon()) {
    try {
      alive.push(
        ...unstampedClaudeHolders(
          await snapshotProcessTableAsync({ timeout: 5000 }),
          stampedPanePids,
        ),
      );
    } catch {
      alive.push(
        ...liveClaudeSessions().filter((s) => s.id.startsWith("pid:")),
      );
    }
  }
  reconcileLiveClaudeSessions(alive);
}

// Snapshot this machine's installed agent-feature snippets + stable mode from
// local config, keyed by canonical slug (the web never sees the slug→config-key
// mapping). Reported on every heartbeat so the Settings page mirrors what each
// device actually has — and reflects a `cast install`/`--disable` within ~30s.
export function buildDeviceSettingsPayload(
  config: Config | null,
): (DeviceSnippetSettings & MachineSettingValues) | undefined {
  if (!config) return undefined;
  const snippets: Record<string, boolean> = {};
  for (const s of SNIPPET_CATALOG) {
    const v = (config as any)[s.enabledKey];
    if (typeof v === "boolean") {
      snippets[s.slug] = v;
      // Mirror under the pre-rename key so stale clients still see the flag.
      if (s.wireSlug) snippets[s.wireSlug] = v;
    }
  }
  return {
    snippets,
    stable_mode: (config as any).stable_mode ?? "off",
    stable_global: (config as any).stable_global === true,
    // The server's auto-switch loop reads this to decide whether a Codex reset
    // credit is even on the table (ct-49529). It only ever proposes: the redeem
    // handler re-reads the config before spending anything.
    codex_reset_credit_auto: config.codex_reset_credit_auto === true,
    // hooks_enabled, auto_update, session_trailer: on unless turned off.
    ...machineSettingValues(config as unknown as Record<string, unknown>),
  };
}

// Each change goes to the daemon log once, when this daemon first sees it,
// whether or not the beat that carries it lands.
let harnessLoggedThrough = 0;

export function logNewHarnessChanges(changes: HarnessChange[]): void {
  for (const c of changes) {
    if (c.at <= harnessLoggedThrough) continue;
    log(`[HARNESS] ${formatHarnessChange(c)}`);
    harnessLoggedThrough = c.at;
  }
}

// The newer release this binary could update to, or null. The updater polls
// its manifest at most once per interval and caches the answer, so this is a
// file read on most beats; it runs off the beat so a slow manifest fetch never
// delays presence.
export let updateAvailable: string | null = null;

export let updateChecked = false;

let updateCheckInFlight = false;

export async function refreshUpdateAvailable(force = false): Promise<void> {
  if (updateCheckInFlight || isDevMode()) return;
  updateCheckInFlight = true;
  try {
    updateAvailable = await checkForUpdates(force);
    updateChecked = true;
  } catch {
    // Keep the last answer; the next beat asks again.
  } finally {
    updateCheckInFlight = false;
  }
}
