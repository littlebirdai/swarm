import type {
  ClaudeSessionInfo,
  GitInfo,
  ConversationCache,
  PermissionMode,
  LogLevel,
} from "./daemon-commands/dependencies.js";
import type { RawMessage } from "./transcript-pass-support.js";
import type { AgentClientId } from "@codecast/agent-clients/agentClients";
import type { Config } from "./config/types.js";
import type { DaemonState } from "./transcript-pass-state.js";
import type { SyncService } from "./syncService.js";
import type { AgentStatus } from "@codecast/sessions/agentStatus";
import type { CloudAgentRegistry } from "./cloudAgents/index.js";

export type TranscriptPassHost = {
  cacheSessionProcess: (
    sessionId: string,
    info: ClaudeSessionInfo,
    tmuxTarget?: string,
  ) => void;
  decodeProjectDirName: (dirName: string) => string;
  deleteStartedSession: (conversationId: string) => void;
  deltaSessionTitle: (
    metadata: { title?: string },
    messages: RawMessage[],
    mirror: boolean,
  ) => { title?: string; titleIsCustom?: true };
  findCachedSessionIdForConversation: (
    cache: Record<string, string>,
    conversationId: string,
  ) => string | undefined;
  findSessionProcess: (
    sessionId: string,
    agentType?: AgentClientId,
  ) => Promise<ClaudeSessionInfo | null>;
  findTmuxPaneForTty: (
    tty: string,
    candidates?: string[],
  ) => Promise<string | null>;
  findWorkspacePathForCursorConversation: (
    sessionId: string,
  ) => Promise<string | null>;
  getGitInfo: (projectPath: string) => Promise<GitInfo | undefined>;
  handleAuthFailure: () => boolean;
  isAppServerOwnedCodexTranscript: (
    sessionId: string,
    headContent: string,
    liveThreadIds: ReadonlySet<string>,
    persistedThreadIds: ReadonlySet<string>,
    pendingForkParents: ReadonlySet<string>,
  ) => boolean;
  isSyncPaused: () => boolean;
  latestTurnStartTs: (
    messages: Array<{
      role: string;
      timestamp: number;
      toolResults?: unknown[];
    }>,
  ) => number | null;
  markTurnStarted: (sessionId: string, ts: number) => void;
  normalizeTty: (tty: string) => string;
  psSnapshotLines: (args: string[]) => Promise<string[]>;
  pushSessionIdBinding: (
    conversationId: string,
    sessionId: string,
    projectPath?: string,
    gitRoot?: string,
    gitRemoteUrl?: string,
  ) => Promise<void>;
  readConfig: () => Config | null;
  readConversationCache: () => ConversationCache;
  readDaemonState: (opts?: { fresh?: boolean }) => DaemonState;
  registerManagedStartedSession: (
    conversationId: string,
    sessionId: string,
    tmuxSession: string,
  ) => void;
  resetAuthFailureCount: () => void;
  saveConversationCache: (cache: ConversationCache) => void;
  savePlanModeCache: () => void;
  sendAgentStatus: (
    syncService: SyncService,
    conversationId: string,
    sessionId: string,
    status: AgentStatus,
    clientTs?: number,
    permissionMode?: PermissionMode,
    presumed?: boolean,
    opts?: { hibernatedAt?: number | null; sessionBoundary?: boolean },
  ) => void;
  startCodexPermissionPoller: (sessionId: string, tmuxSession: string) => void;
  stopManagedSessionHeartbeat: (sessionId: string | undefined) => void;
  syncSkillsForConversation: (
    conversationId: string,
    projectPath: string | undefined,
    syncService: SyncService,
  ) => void;
  tmuxExec: (
    args: string[],
    opts?: {
      timeout?: number;
      killSignal?: string;
      env?: Record<string, string | undefined>;
    },
  ) => Promise<{ stdout: string; stderr: string }>;
  transcriptGitInfo: (
    projectPath: string | undefined,
    sessionId: string,
  ) => Promise<GitInfo | undefined>;
  transcriptWarningLevel: (warning: string) => LogLevel;
  tryRegisterSessionProcess: (
    sessionId: string,
    agentType: AgentClientId,
  ) => void;
  activeConfig: () => Config | null;
  conversationCacheRef: () => ConversationCache | null;
  syncServiceRef: () => SyncService | null;
  cloudAgents: () => CloudAgentRegistry;
  execAsync: (
    cmd: string,
    opts?: any,
  ) => Promise<{ stdout: string; stderr: string }>;
  SAFE_ENV: NodeJS.ProcessEnv;
};

let boundHost: TranscriptPassHost | null = null;

export function bindTranscriptPassHost(host: TranscriptPassHost): void {
  boundHost = host;
}

export function passHost(): TranscriptPassHost {
  if (!boundHost)
    throw new Error("transcript passes used before the daemon bound it");
  return boundHost;
}
