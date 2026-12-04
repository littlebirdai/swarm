import type { DaemonState } from "./transcript-pass-state.js";
import type { ClaudeSessionInfo } from "./daemon-commands/dependencies.js";
import type { ClaudeSdkBackend } from "./claudeSdk/backend.js";
import type { AgentClientId } from "@swarm/agent-clients/agentClients";
import type { TurnClaimRecovery } from "./turnClaims.js";
import type { WalkFile, WalkOptions } from "./fsWalk.js";
import type { SyncService } from "./syncService.js";
import type { BootPacingPlan } from "./bootPacing.js";
import type { Config } from "./config/types.js";

export type WatchdogHost = {
  bootPacing: () => BootPacingPlan;
  classifyTickWindow: (
    elapsedMs: number,
    cpuMs: number,
    monoElapsedMs: number,
  ) => {
    stalled: boolean;
    recover: boolean;
  };
  claudeSdkBackend: () => ClaudeSdkBackend | null;
  clearCrashCount: () => void;
  CRASH_FILE: () => string;
  DAEMON_LAUNCHD_LABEL: () => "ai.littlebird.swarm.daemon";
  daemonVersion: () => string | undefined;
  deleteStartedSession: (conversationId: string) => void;
  detectSessionAgentType: (sessionId: string) => AgentClientId;
  EVENT_LOOP_CHECK_INTERVAL_MS: () => number;
  EVENT_LOOP_LAG_THRESHOLD_MS: () => number;
  findSessionProcess: (
    sessionId: string,
    agentType?: AgentClientId,
  ) => Promise<ClaudeSessionInfo | null>;
  findStaleCodexSessionFiles: (maxAgeMs?: number) => Promise<string[]>;
  findStaleFiles: (
    root: string,
    walk: WalkOptions,
    maxAgeMs: number,
    isStale: (file: WalkFile) => boolean,
  ) => Promise<string[]>;
  findStaleSessionFiles: (maxAgeMs?: number) => Promise<string[]>;
  flushRemoteLogs: () => Promise<void>;
  getCursorMaxRowId: (dbPath: string) => number;
  getCursorWorkspaceFolderPath: (workspaceStorageDir: string) => string | null;
  getCursorWorkspaceStoragePath: () => string | null;
  getDaemonExecInfo: () => {
    executablePath: string;
    args: string[];
  };
  hibernatedSessions: () => Set<string>;
  isInWakeGrace: () => boolean;
  isSyncPaused: () => boolean;
  lastEventLoopTick: () => number;
  setLastEventLoopTick: (value: number) => void;
  lastEventLoopTickMono: () => number;
  setLastEventLoopTickMono: (value: number) => void;
  lastWatcherEventTime: () => number;
  setLastWatcherEventTime: (value: number) => void;
  launchedTranscript: (
    sessionId: string | undefined,
    filePath?: string,
  ) => boolean;
  liveWorkflowRunIds: () => Promise<Set<string> | null>;
  logLifecycle: (event: string, details?: string) => void;
  ownedByAnotherDevice: (
    info:
      | {
          ownerDeviceId?: string | null;
        }
      | null
      | undefined,
  ) => boolean;
  PID_FILE: () => string;
  pushUnsyncedFilesHandler: () => ((reason: string) => Promise<void>) | null;
  readConfig: () => Config | null;
  readDaemonState: (opts?: { fresh?: boolean }) => DaemonState;
  readLaunchdDaemonJobAsync: () => Promise<{
    loaded: boolean;
    pid: number | null;
  }>;
  reapOrphanedTmuxClients: () => Promise<void>;
  RECONCILIATION_INTERVAL_MS: () => number;
  resolveSessionId: (filePath: string) => string;
  resolveTranscriptProjectPath: (filePath: string, dirName: string) => string;
  restartDaemonProcess: (reason: string) => void;
  restartingSessionIds: () => Map<string, number>;
  runBounded: <T>(
    items: T[],
    concurrency: number,
    fn: (item: T) => Promise<void>,
    label?: string,
  ) => Promise<void>;
  saveDaemonState: (updates: Partial<DaemonState>) => void;
  syncServiceRef: () => SyncService | null;
  tmuxExec: (
    args: string[],
    opts?: {
      timeout?: number;
      killSignal?: string;
      env?: Record<string, string | undefined>;
    },
  ) => Promise<{
    stdout: string;
    stderr: string;
  }>;
  turnClaimBootDone: () => boolean;
  turnClaimRecovery: () => TurnClaimRecovery | null;
  validateProcessCache: () => Promise<void>;
  VERSION_CHECK_INTERVAL_MS: () => number;
  wakeRecoveryHandler: () => (() => void) | null;
  WATCHDOG_INTERVAL_MS: () => number;
};

let boundHost: WatchdogHost | null = null;

export function bindWatchdogHost(host: WatchdogHost): void {
  boundHost = host;
}

export function watchdogHost(): WatchdogHost {
  if (!boundHost)
    throw new Error("the watchdog used before the daemon bound it");
  return boundHost;
}
