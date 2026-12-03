import type { createEdgeMachineCoordinator } from "./heartbeat-flush.js";
import type { ConversationCache } from "./daemon-commands/dependencies.js";
import type { AgentClientId } from "@codecast/agent-clients/agentClients";
import type { ReapPlan } from "./hook-server-host.js";
import type { ProcessOwnership } from "./sessionProcessMatcher.js";
import type { SyncService } from "./syncService.js";
import type {
  HookClaimEntry,
  SessionProcessFacade,
} from "@codecast/session-process";
import type { Config } from "./config/types.js";
import type { CodexOwnedPilot } from "./execution/codex-owned-pilot.js";

export type ReaperHost = {
  acquireSessionProcessOwnership: (
    sessionId: string,
    signal?: AbortSignal,
  ) => Promise<ProcessOwnership>;
  activeConfig: () => Config | null;
  closeReapPlanTmux: (plan: {
    server?: string;
    sideSessions: string[];
  }) => Promise<void>;
  codexOwnedPilot: () => CodexOwnedPilot | undefined;
  detectSessionAgentType: (sessionId: string) => AgentClientId;
  ensureManagedSessionHeartbeat: (
    sessionId: string,
    source?: "transcript",
  ) => void;
  ensureSessionProcess: () => Promise<SessionProcessFacade>;
  forgetHibernationPark: (sessionId: string | undefined) => void;
  getAuthToken: () => string | null;
  getSessionAwakeIdleMs: (sessionId: string) => number;
  getTmuxSessionOption: (
    sessionName: string,
    optionName: string,
  ) => Promise<string | null>;
  heartbeatSupervisor: () => ReturnType<typeof createEdgeMachineCoordinator>;
  hibernatedSessions: () => Set<string>;
  hibernationStampCleared: () => Map<string, string>;
  hookClaimsForPid: {
    (pid: number): Promise<HookClaimEntry[]>;
    (
      pid: number,
      opts: {
        fresh: true;
        registryDir?: string;
      },
    ): Promise<HookClaimEntry[] | null>;
  };
  killTmuxSessionAndTree: (
    tmuxSession: string,
    reason?: string,
  ) => Promise<void>;
  liveWorkflowRunIds: () => Promise<Set<string> | null>;
  openPermissionDialogs: () => Set<string>;
  queueHibernationStamp: (
    sessionId: string,
    conversationId: string | undefined,
    at: number | null,
  ) => void;
  readConversationCache: () => ConversationCache;
  RESTART_GUARD_TTL_MS: () => 60000;
  restartingSessionIds: () => Map<string, number>;
  stopCodexPermissionPoller: (sessionId: string) => void;
  stopManagedSessionHeartbeat: (sessionId: string | undefined) => void;
  stopReapPlan: (
    plan: ReapPlan,
    opts?: {
      recheck?: boolean;
    },
  ) => Promise<number>;
  syncServiceRef: () => SyncService | null;
  setSyncServiceRef: (value: SyncService | null) => void;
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
  tmuxPaneCwd: (target: string) => Promise<string | undefined>;
  tmuxSessionReapPlan: (tmuxSession: string) => Promise<
    ReapPlan & {
      panePids: number[];
      server?: string;
      serverPid?: number;
      sideSessions: string[];
      complete: boolean;
    }
  >;
  tmuxTargetLocks: () => Map<string, Promise<void>>;
  validateTmuxTarget: (target: string) => boolean;
};

let boundHost: ReaperHost | null = null;

export function bindReaperHost(host: ReaperHost): void {
  boundHost = host;
}

export function reaperHost(): ReaperHost {
  if (!boundHost)
    throw new Error(
      "the orphan reaper and hibernation used before the daemon bound it",
    );
  return boundHost;
}
