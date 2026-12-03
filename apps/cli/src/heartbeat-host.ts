import type { createEdgeMachineCoordinator } from "./heartbeat-flush.js";
import type { DaemonState } from "./transcript-pass-state.js";
import type { ConversationCache } from "./daemon-commands/dependencies.js";
import type { ClaudeSdkBackend } from "./claudeSdk/backend.js";
import type { ProcessLineage } from "./processLineage.js";
import type { CodexAppServer } from "./codex-app-server.js";
import type { CodexRecoveryQueue } from "./codexRecoveryQueue.js";
import type { SyncService } from "./syncService.js";
import type { SessionProcessFacade } from "@codecast/session-process";
import type { RetryQueue } from "@codecast/transcript-ingest/retry-queue";
import type { BootPacingPlan } from "./bootPacing.js";
import type { CloudAgentRegistry } from "./cloudAgents/index.js";
import type { Config } from "./config/types.js";
import type { CodexOwnedPilot } from "./execution/codex-owned-pilot.js";

export type HeartbeatHost = {
  activeConfig: () => Config | null;
  APP_SERVER_THREADS_FILE: () => string;
  applyClaudeCloudSync: (enabled: boolean) => void;
  applyServerSyncSettings: (data: {
    sync_mode?: string;
    sync_projects?: string[];
    sync_excluded?: string[];
  }) => void;
  appServerShuttingDown: () => boolean;
  bootPacing: () => BootPacingPlan;
  buildReverseConversationCache: (
    cache: ConversationCache,
  ) => Record<string, string>;
  classifySharedPidSessions: (
    sessionIds: string[],
    signal?: AbortSignal,
  ) => Promise<Set<string>>;
  claudeSdkBackend: () => ClaudeSdkBackend | null;
  cloudAgents: () => CloudAgentRegistry;
  codexAppServerInstance: () => CodexAppServer | null;
  codexOwnedPilot: () => CodexOwnedPilot | undefined;
  codexRecoveryQueue: () => CodexRecoveryQueue | null;
  conversationCacheRef: () => ConversationCache | null;
  daemonVersion: () => string | undefined;
  deleteStartedSession: (conversationId: string) => void;
  ensureManagedSessionHeartbeat: (
    sessionId: string,
    source?: "transcript",
  ) => void;
  ensureSessionProcess: () => Promise<SessionProcessFacade>;
  ensureTmuxCarriesSessionIds: () => Promise<void>;
  executeCommandBatch: (
    cmds: Array<{
      id: string;
      command: string;
      args?: string;
    }>,
    config: Config,
    source: string,
  ) => Promise<void>;
  findCachedSessionIdForConversation: (
    cache: Record<string, string>,
    conversationId: string,
  ) => string | undefined;
  flushRemoteLogs: () => Promise<void>;
  GIT_PLANE_EVERY_N_FLUSHES: () => 10;
  handleAuthFailure: () => boolean;
  heartbeatHealthCheck: (
    sessionId: string,
    reverse?: Readonly<Record<string, string>>,
  ) => Promise<void>;
  heartbeatSupervisor: () => ReturnType<typeof createEdgeMachineCoordinator>;
  isAutostartEnabled: () => boolean;
  isInWakeGrace: () => boolean;
  killTmuxSessionAndTree: (
    tmuxSession: string,
    reason?: string,
  ) => Promise<void>;
  logLifecycle: (event: string, details?: string) => void;
  ownTokenRejected: () => boolean;
  patchConfig: (updates: Partial<Config>) => void;
  pendingAccountClaimUser: () => string | null;
  setPendingAccountClaimUser: (value: string | null) => void;
  pendingAgentSwitches: () => Map<string, string>;
  PROCESS_LINEAGE_FILE: () => string;
  processLineage: () => ProcessLineage;
  projectRootsHeartbeatFields: () => {
    local_project_roots?: string[];
  };
  readConfig: () => Config | null;
  readDaemonState: (opts?: { fresh?: boolean }) => DaemonState;
  reconcileGatedSnippets: (avail: Record<string, boolean>) => Promise<void>;
  reconcileStatusFromTranscript: (
    sessionId: string,
    syncService: SyncService,
    reverse?: Readonly<Record<string, string>>,
  ) => Promise<void>;
  resetAuthFailureCount: () => void;
  restartDaemonProcess: (reason: string) => void;
  retryQueueRef: () => RetryQueue | null;
  setTmuxSessionOption: (
    sessionName: string,
    optionName: string,
    value: string,
  ) => Promise<void>;
  stopManagedSessionHeartbeat: (sessionId: string | undefined) => void;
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
  touchHostActivity: () => void;
  updateRequestedFile: () => () => string;
  validateTmuxTarget: (target: string) => boolean;
  WIP_SNAPSHOT_EVERY_N_FLUSHES: () => 10;
};

let boundHost: HeartbeatHost | null = null;

export function bindHeartbeatHost(host: HeartbeatHost): void {
  boundHost = host;
}

export function heartbeatHost(): HeartbeatHost {
  if (!boundHost)
    throw new Error("the heartbeat used before the daemon bound it");
  return boundHost;
}
