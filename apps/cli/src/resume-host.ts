import type { ConversationLifecycle, SyncService } from "./syncService.js";
import type { AgentClientId } from "@codecast/agent-clients/agentClients";
import type {
  ClaudeSessionInfo,
  ConversationCache,
  PermissionMode,
} from "./daemon-commands/dependencies.js";
import type { LivenessVerdict } from "@codecast/sessions/liveness";
import type { Config } from "./config/types.js";
import type { ExportResult } from "./jsonlGenerator.js";
import type { ConversationProjectInfo } from "./resumePlacement.js";
import type { OwnerInfo, ResumeOwnerVerdict } from "./resume-state.js";
import type { AgentStatus } from "@codecast/sessions/agentStatus";
import type { StableLaunchPrefs } from "@codecast/snippets/stableContext";
import type { CloudAgentRegistry } from "./cloudAgents/index.js";
import type { ClaudeSdkBackend } from "./claudeSdk/backend.js";
import type { autoResumeSessionInner } from "./auto-resume-inner.js";

export type ResumeHost = {
  agentProcessVerdict: (pid: number) => Promise<boolean | null>;
  assertResumePaneReplaceable: (target: string) => Promise<void>;
  clearHibernationPark: (
    sessionId: string,
    conversationId?: string,
    resumed?: boolean,
  ) => Promise<boolean | null | void> | void;
  conversationForbidsResurrection: (
    conversationId: string,
    sessionId: string,
    context: string,
    opts: { trustStatusFallback: boolean },
    fetchLifecycle?: (
      c: string,
      s: string,
    ) => Promise<ConversationLifecycle | null>,
  ) => Promise<boolean>;
  decodeProjectDirName: (dirName: string) => string;
  ensureManagedSessionHeartbeat: (
    sessionId: string,
    source?: "transcript",
  ) => void;
  findAgentPidInTree: (
    rootPid: number,
    maxDepth?: number,
  ) => Promise<number | null>;
  findSessionProcess: (
    sessionId: string,
    agentType?: AgentClientId,
  ) => Promise<ClaudeSessionInfo | null>;
  findTmuxPaneForTty: (
    tty: string,
    candidates?: string[],
  ) => Promise<string | null>;
  isTmuxAgentAlive: (
    tmuxSession: string,
    sessionId?: string,
  ) => Promise<boolean>;
  mapSessionToConversation: (sessionId: string, conversationId: string) => void;
  paneRouteVerdict: (target: string, pid: number) => Promise<LivenessVerdict>;
  processDeclaredSession: (pid: number) => Promise<string | null>;
  readConfig: () => Config | null;
  readConversationCache: () => ConversationCache;
  reapOrphanedAgent: (
    sessionId: string,
    pid: number,
    pane: string,
    signal?: AbortSignal,
  ) => Promise<void>;
  rebindConversationSession: (
    oldSessionId: string,
    newSessionId: string,
    conversationId: string,
    projectPath?: string,
    conversationCache?: ConversationCache,
  ) => void;
  recordProjectMapping: (key: string, localDir: string) => void;
  refuseResumeNoLocalCheckout: (
    sessionId: string,
    conversationId: string | undefined,
    recordedCwd: string | undefined,
  ) => Promise<string>;
  regenerationCwd: (
    data: ExportResult,
    cwdOverride?: string,
  ) => Promise<string | null>;
  repoCheckoutRoot: (
    commonDir: string | undefined,
    toplevel: string | undefined,
  ) => string | undefined;
  resolveResumeCwdOrRefuse: (opts: {
    recordedCwd?: string;
    cwdOverride?: string;
    conversationId?: string;
    projectInfo?: ConversationProjectInfo | null;
  }) => Promise<string | null>;
  resolveSessionId: (filePath: string) => string;
  resolveTranscriptProjectPath: (filePath: string, dirName: string) => string;
  resumeOwnerVerdict: (input: {
    conversationId: string | undefined;
    localDeviceId: string;
    isRemote: boolean;
    owner: OwnerInfo;
  }) => ResumeOwnerVerdict;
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
  setTmuxSessionOption: (
    sessionName: string,
    optionName: string,
    value: string,
  ) => Promise<void>;
  stampCodexPaneAccount: (
    agentType: string,
    tmuxSession: string,
    conversationId?: string,
  ) => Promise<void>;
  startCodexPermissionPoller: (sessionId: string, tmuxSession: string) => void;
  stopCodexPermissionPoller: (sessionId: string) => void;
  stopManagedSessionHeartbeat: (sessionId: string | undefined) => void;
  tmuxAgentLiveness: (
    tmuxSession: string,
    sessionId?: string,
  ) => Promise<boolean | null>;
  tmuxExec: (
    args: string[],
    opts?: {
      timeout?: number;
      killSignal?: string;
      env?: Record<string, string | undefined>;
    },
  ) => Promise<{ stdout: string; stderr: string }>;
  tmuxExecSync: (
    args: string[],
    opts?: {
      timeout?: number;
      killSignal?: string;
      env?: Record<string, string | undefined>;
    },
  ) => string;
  typeIntoPane: (target: string, command: string) => Promise<void>;
  writeGrokStableRulesFile: (
    config: Config | null,
    cwd: string | undefined,
    prefs: StableLaunchPrefs | undefined,
    key: string,
    conversationId?: string,
  ) => Promise<string | undefined>;
  activeConfig: () => Config | null;
  conversationCacheRef: () => ConversationCache | null;
  syncServiceRef: () => SyncService | null;
  cloudAgents: () => CloudAgentRegistry;
  claudeSdkBackend: () => ClaudeSdkBackend | null;
  resumeTransferTouchMs: () => number;
  resumeInnerForTests: () => typeof autoResumeSessionInner | null;
  execAsync: (
    cmd: string,
    opts?: any,
  ) => Promise<{ stdout: string; stderr: string }>;
  SAFE_ENV: NodeJS.ProcessEnv;
};

let boundHost: ResumeHost | null = null;

export function bindResumeHost(host: ResumeHost): void {
  boundHost = host;
}

export function resumeHost(): ResumeHost {
  if (!boundHost)
    throw new Error("session resume used before the daemon bound it");
  return boundHost;
}
