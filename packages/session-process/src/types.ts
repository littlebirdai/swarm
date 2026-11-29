import type { HandlerLimits } from "@codecast/edge-supervisor";

export type SessionProcessLogLevel = "info" | "warn" | "debug" | "error";

export type SessionProcessInfo = {
  pid: number;
  tty: string;
  sessionId: string;
  termProgram?: string;
};

export type CachedSessionProcess = {
  pid: number;
  tty: string;
  tmuxTarget?: string;
  termProgram?: string;
  lastVerified: number;
  filledAt: number;
};

export type HookClaimEntry = {
  sessionId: string;
  ts: number;
  launchToken?: string;
};

export type HookClaimFileEntry = {
  mtimeMs: number;
  pid: number | null;
  claim: HookClaimEntry | null;
};

export type ProcessIdentityDeps = {
  exec: (cmd: string) => Promise<{ stdout: string }>;
  claims: (pid: number) => Promise<HookClaimEntry[]>;
  now: () => number;
  argvSessionId: (argv: string) => string | null;
  processStartSecFromEtime: (
    etime: string,
    sampledAtMs: number,
  ) => number | null;
};

export type ProcessIdentityResult = {
  argvId: string | null;
  claims: HookClaimEntry[];
  processStartSec: number | null;
};

export type ProcessIdentityVerdict = {
  verdict: "owned" | "foreign" | "unknown";
  declared: string | null;
  reason?: string;
};

export type CodexProcessCandidate = {
  pid: number;
  tty: string;
  tmuxTarget: string | null;
};

export type ManagedSessionCatalogRow = {
  session_id: string;
  tmux_session?: string | null;
  agent_pid?: number | null;
};

export type SessionProcessHost = {
  configDir: string;
  homeDir: () => string;
  platform: string;
  safeEnv: NodeJS.ProcessEnv;
  log: (message: string, level?: SessionProcessLogLevel) => void;
  shortId: (id: string) => string;
  execCommand: (
    cmd: string,
    opts?: { timeout?: number; killSignal?: NodeJS.Signals },
  ) => Promise<{ stdout: string }>;
  execFile: (
    file: string,
    args: string[],
    opts: {
      timeout: number;
      killSignal: NodeJS.Signals;
      maxBuffer: number;
      env: NodeJS.ProcessEnv;
    },
  ) => Promise<{ stdout: string }>;
  hasTmux: () => boolean;
  tmuxExec: (
    args: string[],
    opts?: { timeout?: number; killSignal?: NodeJS.Signals },
  ) => Promise<{ stdout: string }>;
  findTmuxPaneForTty: (tty: string) => Promise<string | null>;
  findTmuxSessionsById: (sessionId: string) => Promise<string[]>;
  isTmuxSessionMissingError: (err: unknown) => boolean;
  classifyTmuxLiveness: (input: {
    panePid: number | "gone" | null;
    agent: number | "absent" | null;
    pane: string | null;
  }) => boolean | null;
  isRecognizedAgentComm: (comm: string) => boolean;
  normalizeTty: (tty: string) => string;
  terminalProgramOf: (pid: number) => string | undefined;
  terminalProgramOnTty: (pid: number) => Promise<string | undefined>;
  argvSessionId: (argv: string) => string | null;
  processStartSecFromEtime: (
    etime: string,
    sampledAtMs: number,
  ) => number | null;
  processDeclaredSessionId: (identity: {
    argvId: string | null;
    claims: readonly HookClaimEntry[];
    processStartSec: number | null;
  }) => string | null;
  judgeProcessIdentity: (input: {
    sessionId: string;
    argvId: string | null;
    claims: HookClaimEntry[];
    processStartSec: number | null;
    staleLaunchToken?: (token: string) => boolean;
  }) => ProcessIdentityVerdict;
  registrationPredatesProcess: (
    registeredAtSec: number | undefined,
    processStartSec: number | null,
  ) => boolean;
  registeredTerminalFor: (reg: unknown, pid: number) => string | undefined;
  registrySupersedesCachedPid: (
    reg: {
      pid?: unknown;
      ts?: unknown;
      term?: unknown;
      src?: unknown;
    } | null,
    cachedPid: number,
    cachedFilledAtMs: number,
  ) => boolean;
  isStaleLaunchToken: (token: string) => boolean;
  agentBinaryFor: (agentType: string) => string;
  isResumeInvocation: (agentType: string, line: string) => boolean;
  hasCodexSessionFileOpen: (lsofOut: string, sessionId: string) => boolean;
  choosePreferredCodexCandidate: (
    candidates: CodexProcessCandidate[],
  ) => CodexProcessCandidate | null;
  findCursorCliChat: (
    home: string,
    sessionId: string,
  ) => Promise<{ dir: string } | null>;
  pidsWithFileOpen: (filePath: string) => Promise<number[]>;
  isDaemonGuessForSubagent: (reg: unknown, jsonlPath: string | null) => boolean;
  findSessionJsonlPath: (sessionId: string) => string | null;
  readFileHeadLines: (filePath: string) => string;
  extractCwd: (
    content: string,
    opts?: { quiet?: boolean },
  ) => string | null | undefined;
  extractCodexCwd: (content: string) => string | null;
  cwdMatchCandidates: (
    jsonlPath: string,
    projectCwd: string,
    deps: {
      psLines: () => Promise<string[]>;
      cwds: (pids: number[]) => Promise<Map<number, string | null>>;
      claimedElsewhere: (pid: number) => boolean;
    },
  ) => Promise<{
    candidates: Array<{ pid: number; tty: string }>;
    unclaimed: Array<{ pid: number; tty: string }>;
  }>;
  lsofCwds: (pids: number[]) => Promise<Map<number, string | null>>;
  sessionRegistryProcessAlive: (sessionId: string) => boolean;
  hasManagedHeartbeat: (sessionId: string) => boolean;
  ensureManagedHeartbeat: (sessionId: string, source: "transcript") => void;
  readConversationCache: () => Record<string, string>;
  registerManagedSession: (
    sessionId: string,
    pid: number,
    tmuxSession?: string,
    conversationId?: string,
  ) => Promise<{ notOwner?: boolean } | unknown> | undefined;
  listManagedSessions: () =>
    | Promise<ManagedSessionCatalogRow[] | null>
    | undefined;
  isInWakeGrace: () => boolean;
  ownsCodexThread: (sessionId: string) => boolean;
  isHookRegistration?: (reg: unknown) => boolean;
  now?: () => number;
  killProcess?: (pid: number, signal?: NodeJS.Signals) => void;
  processCache?: Map<string, CachedSessionProcess>;
  deadClaims?: Map<string, unknown>;
};

export type SessionProcessOptions = {
  host?: SessionProcessHost;
  limits?: HandlerLimits;
};

export type SessionProcessFacade = {
  registerOpportunistic(
    sessionId: string,
    agentType: string,
    signal?: AbortSignal,
  ): Promise<void>;
  reconcileLiveness(platform?: string, signal?: AbortSignal): Promise<void>;
  validateCache(signal?: AbortSignal): Promise<void>;
  reapOrphanedTmuxClients(signal?: AbortSignal): Promise<void>;
  forgetSession(sessionId: string, signal?: AbortSignal): Promise<void>;
  findSessionProcess(
    sessionId: string,
    agentType?: string,
    signal?: AbortSignal,
  ): Promise<SessionProcessInfo | null>;
  getCachedSessionProcess(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<SessionProcessInfo | null>;
  cacheSessionProcess(
    sessionId: string,
    info: SessionProcessInfo,
    tmuxTarget?: string,
  ): void;
  isTmuxAgentAlive(
    tmuxSession: string,
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<boolean>;
  tmuxAgentLiveness(
    tmuxSession: string,
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<boolean | null>;
  findAgentPidInTree(
    rootPid: number,
    maxDepth?: number,
    signal?: AbortSignal,
  ): Promise<number | null>;
  isAgentProcess(pid: number, signal?: AbortSignal): Promise<boolean>;
  agentProcessVerdict(
    pid: number,
    signal?: AbortSignal,
  ): Promise<boolean | null>;
  ttyOfPid(pid: number, signal?: AbortSignal): Promise<string>;
  describeProcessIdentity(
    pid: number,
    deps?: ProcessIdentityDeps,
    signal?: AbortSignal,
  ): Promise<ProcessIdentityResult>;
  hookClaimsForPid(
    pid: number,
    signal?: AbortSignal,
  ): Promise<HookClaimEntry[]>;
  hookClaimsForPid(
    pid: number,
    opts: { fresh: true; registryDir?: string },
    signal?: AbortSignal,
  ): Promise<HookClaimEntry[] | null>;
  processDeclaredSession(
    pid: number,
    signal?: AbortSignal,
  ): Promise<string | null>;
  rejectsForeignProcess(
    sessionId: string,
    pid: number,
    via: string,
    registeredAtSec?: number,
    signal?: AbortSignal,
  ): Promise<boolean>;
  registryRegistrationFor(sessionId: string): unknown;
  dropSupersededProcessCacheEntry(sessionId: string): boolean;
  psSnapshotLines(args: string[], signal?: AbortSignal): Promise<string[]>;
  getDeadClaim(sessionId: string): unknown;
  runReconcileNow(platform?: string, signal?: AbortSignal): Promise<void>;
  runValidateCacheNow(signal?: AbortSignal): Promise<void>;
  runReapOrphanedTmuxClientsNow(signal?: AbortSignal): Promise<void>;
  runRegisterOpportunisticNow(sessionId: string, agentType: string): void;
  clearCachedSessionSync(sessionId: string): void;
  dispose(): Promise<void>;
};
