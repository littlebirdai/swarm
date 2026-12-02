import * as path from "path";
import * as fs from "fs";
import type { WorkerHealth } from "@codecast/machines/worker-health";
import type { LoopFreezeState } from "./loopFreezeState.js";
import type { FleetCounts } from "./fleetCounts.js";
import type { HangMarker } from "./daemonMarkers.js";
import type { BootPacingTier } from "./bootPacing.js";
import type { AgentStatus } from "@codecast/sessions/agentStatus";
import type {
  PermissionMode,
  StartedSessionInfo,
} from "./daemon-commands/dependencies.js";
import type {
  PersistedCodexThread,
  AppServerThreadEntry,
} from "./codexTurnRecovery.js";
import { log } from "./daemon-log.js";
import { defaultConfigDir } from "./config/configDir.js";

const CONFIG_DIR = defaultConfigDir();

const STARTED_SESSIONS_FILE = path.join(CONFIG_DIR, "started-sessions.json");

export interface PendingMessages {
  [sessionId: string]: Array<{
    uuid?: string;
    role: "human" | "assistant" | "system";
    content: string;
    timestamp: number;
    filePath: string;
    fileSize: number;
    ingestKey?: string;
    ingestSignature?: string;
    ingestIdentity?: string;
    ingestClient?: string;
    thinking?: string;
    toolCalls?: Array<{
      id: string;
      name: string;
      input: Record<string, unknown>;
    }>;
    toolResults?: Array<{
      toolUseId: string;
      content: string;
      isError?: boolean;
    }>;
    images?: Array<{
      mediaType: string;
      data?: string;
      localPath?: string;
      storageId?: string;
    }>;
    subtype?: string;
    model?: string;
  }>;
}

export interface DaemonState {
  workerPoolHealth?: WorkerHealth;
  probeHealth?: WorkerHealth;
  connected?: boolean;
  lastSyncTime?: number;
  pendingQueueSize?: number;
  pendingSyncMessages?: number;
  pendingSyncConversations?: number;
  pendingSyncOldestMs?: number;
  pendingSyncNoProgressMs?: number;
  timestamp?: number;
  authExpired?: boolean;
  /** The team whose admins removed this machine (its sign-in was revoked with it). */
  removedBy?: string;
  authFailureCount?: number;
  lastWatchdogCheck?: number;
  watchdogRestarts?: number;
  lastHeartbeatTick?: number;
  runtimeVersion?: string;
  lastSelfHealRestart?: number;
  // Loop freeze budget, written by the 30s monitor tick so `cast health` can
  // print it without asking the daemon.
  loopFreeze?: LoopFreezeState;
  fleetCounts?: FleetCounts;
  // macOS App Data (TCC) outcome for Cursor's data dir, recorded so later
  // logins can start the watcher without re-touching an undecided TCC state
  // (see cursorWatcherDecision) and doctor can explain a denial.
  cursorAccess?: "granted" | "denied";
  // Hang marker left by the PREVIOUS daemon and consumed at this boot, so the
  // stall survives the process that suffered it (see daemonMarkers.ts).
  lastHang?: HangMarker;
  // How hard the last boot was allowed to push (bootPacing.ts): the tier and
  // the signals that chose it, for `cast doctor` and the Machines page.
  bootPacingTier?: BootPacingTier;
  bootPacingReason?: string;
  // Repo roots this daemon has created worktrees in, so the warm pool
  // maintainers come back after a restart instead of waiting for the next
  // create to rediscover them (registerWorktreePool).
  worktreePoolRepos?: string[];
}

export const idleTimers = new Map<string, ReturnType<typeof setTimeout>>();

export type HookStatusData = {
  status: AgentStatus;
  ts: number;
  permission_mode?: PermissionMode;
  message?: string;
  transcript_path?: string;
  // The settle is a SESSION BOUNDARY, not a turn ending: SessionStart
  // (startup/resume/clear) or a manual PostCompact landing the pane at an idle
  // prompt. Carried to the server so the needs-input push, the settle
  // classifier and unread all stand down for it (ct-49533).
  session_boundary?: boolean;
  // When the lead turn ended, in SECONDS like `ts`. Stamped by the Stop hook.
  // A session the harness keeps alive for background work settles as "waiting"
  // and its status then stops moving, so this is the only per-turn identity a
  // consumer can dedupe on.
  turn_completed_at?: number;
  // Which LAUNCH posted this (ct-49532). Forwarded by codecast-status.sh from
  // the pane env; absent from a hook script installed before it shipped.
  launch_token?: string;
  // Claude Code is showing a permission dialog: a PermissionRequest event,
  // which fires only for a prompt it puts on screen, in every permission mode.
  // A hook's "ask" (cc-plugin-privacy confirming a command that holds an email)
  // raises one even under bypassPermissions, so it is never a phantom.
  dialog?: boolean;
};

export const lastHookStatus = new Map<string, HookStatusData>();

export const pendingInteractivePrompts = new Map<
  string,
  {
    timestamp: number;
    options: Array<{ label: string; description?: string }>;
    isConfirmation?: boolean;
    deniesAt?: number;
  }
>();

export const syncStats = {
  messagesSynced: 0,
  conversationsCreated: 0,
  sessionsActive: new Set<string>(),
  lastReportTime: Date.now(),
  errors: 0,
  warnings: 0,
};

export const bakImageRecoveryDone = new Set<string>();

export const codexModelPositions = new Map<
  string,
  { offset: number; model?: string }
>();

export const geminiSyncedCounts = new Map<string, number>();

// Count of ParsedMessages last synced per opencode session. Unlike the gemini
// counter this is keyed by session id (opencode has no single file) and is used to
// bound the batch, not to skip: opencode messages stream their content into parts,
// so we re-send the last already-synced message too (addMessages upserts by uuid,
// patching it in place) to pick up a message whose body grew after its first sync.
export const opencodeSyncedCounts = new Map<string, number>();

// pi sessions re-parse the whole JSONL each pass, but unlike gemini the parser
// resolves the ACTIVE BRANCH of an id/parentId tree — a /tree branch switch makes
// the active branch shrink or diverge while the file grows. A count-based delta
// guard (allMessages.length <= previousCount) therefore either silently drops the
// new branch's turns or splices branch A's prefix onto branch B's tail. Instead we
// track the exact set of synced message uuids per file: new turns are the active
// messages not yet synced (a divergent branch's turns always fall here, never
// skipped), and orphans are synced uuids that dropped off the active branch (the
// abandoned branch). Keyed by file path; in-memory only (a daemon restart resets to
// empty, which re-syncs the full active branch idempotently via uuid upsert).
// Shared by pi AND grok (processTranscriptDeltaSession): grok's rewind_marker
// drops accumulated turns exactly the way a pi branch switch does, and the two
// clients' transcript roots are disjoint so one path-keyed map serves both.
// The value maps each synced uuid to its messageSyncSig — grok STREAMS chunks
// into a message whose uuid stays stable (the parser coalesces them, keyed by
// the opening line), so uuid membership alone would freeze every message at
// whatever prefix the first watcher pass caught.
export const piSyncedSigs = new Map<string, Map<string, string>>();

export type PersistedAppServerThreadRecord = PersistedCodexThread;

export const appServerThreads = new Map<string, AppServerThreadEntry>();

export const appServerConversations = new Map<string, string>();

export const persistedAppServerThreads = new Map<
  string,
  PersistedAppServerThreadRecord
>();

export const STARTED_SESSION_TTL_MS = 24 * 60 * 60 * 1000;

class PersistedStartedSessions extends Map<string, StartedSessionInfo> {
  constructor() {
    super();
    this.load();
  }

  set(key: string, value: StartedSessionInfo): this {
    super.set(key, value);
    this.save();
    return this;
  }

  delete(key: string): boolean {
    const result = super.delete(key);
    if (result) this.save();
    return result;
  }

  private save(): void {
    try {
      const data: Record<string, StartedSessionInfo> = {};
      const now = Date.now();
      for (const [k, v] of this) {
        if (now - v.startedAt < STARTED_SESSION_TTL_MS) data[k] = v;
      }
      fs.writeFileSync(STARTED_SESSIONS_FILE, JSON.stringify(data), "utf-8");
    } catch {}
  }

  private load(): void {
    try {
      if (!fs.existsSync(STARTED_SESSIONS_FILE)) return;
      const raw = JSON.parse(fs.readFileSync(STARTED_SESSIONS_FILE, "utf-8"));
      const now = Date.now();
      for (const [k, v] of Object.entries(raw) as [
        string,
        StartedSessionInfo,
      ][]) {
        if (now - v.startedAt < STARTED_SESSION_TTL_MS) {
          super.set(k, v);
        }
      }
      if (this.size > 0) {
        log(`Loaded ${this.size} started session(s) from disk`);
      }
    } catch {}
  }
}

export const startedSessionTmux = new PersistedStartedSessions();

export const planHandoffChildren = new Map<string, string>();

export const planModeSynced = new Set<string>();

export const planModePlanMap = new Map<string, string>(); // sessionId -> plan short_id
export const planModeTaskMap = new Map<string, Map<string, string>>(); // sessionId -> (localTaskId -> shortId)

// Track subagent sessions whose parent hasn't been cached yet: childSessionId -> parentSessionId
export const pendingSubagentParents = new Map<string, string>();

// Track subagent descriptions read from .meta.json: sessionId -> description
export const subagentDescriptions = new Map<string, string>();

interface CachedProcessInfo {
  pid: number;
  tty: string;
  tmuxTarget?: string;
  termProgram?: string;
  lastVerified: number;
  // When this mapping was FILLED (not last revalidated): the reference point a
  // newer hook-written registry registration supersedes (see
  // registrySupersedesCachedPid — the stale-pid self-heal).
  filledAt: number;
}

export const sessionProcessCache = new Map<string, CachedProcessInfo>();
