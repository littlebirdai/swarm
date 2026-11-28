import type {
  TranscriptAppendResult,
  TranscriptAppendWrite,
} from "@codecast/edge-contract";
import type {
  HandlerLimits,
  IngestTranscriptSource,
} from "@codecast/edge-supervisor";

export type TranscriptSubmission =
  | TranscriptAppendResult
  | { status: "legacy" };

export type SyncTranscriptUplink = {
  submit(write: TranscriptAppendWrite): Promise<TranscriptSubmission>;
  waitForReplay(conversationId: string): Promise<void>;
};

export interface TranscriptUplinkClientLike extends SyncTranscriptUplink {
  start(): Promise<void>;
  close(): Promise<void>;
}

export type TranscriptDeadlineHooks = {
  readonly check?: () => void;
  readonly checkTranscriptDeadline?: () => void;
  readonly outside?: <T>(fn: () => Promise<T>) => Promise<T>;
  readonly outsideTranscriptDeadline?: <T>(fn: () => Promise<T>) => Promise<T>;
};

export type TranscriptUplinkSyncTarget = {
  setApiToken(token: string): void;
  setTranscriptUplink(
    uplink: SyncTranscriptUplink | undefined,
    expected?: SyncTranscriptUplink,
  ): void;
  replayTranscriptWrite(
    write: TranscriptAppendWrite,
    bearer: string,
  ): Promise<TranscriptAppendResult>;
};

export type TranscriptUplinkOpener = (
  sync: Pick<TranscriptUplinkSyncTarget, "replayTranscriptWrite">,
  options: {
    convexUrl: string;
    account: string;
    bearer: () => string | null;
  },
) => Promise<TranscriptUplinkClientLike> | TranscriptUplinkClientLike;

export type TranscriptUplinkStartOptions = {
  convexUrl: string;
  account: string | undefined;
  readConfig: () => {
    user_id?: string;
    convex_url?: string;
    auth_token?: string;
  } | null;
  logError: (message: string, error: Error) => void;
  openUplink: TranscriptUplinkOpener;
};

export type TranscriptRetrySource = {
  client: string;
  file: string;
  sessionId: string;
};

export interface TranscriptInvalidator {
  invalidate(): void;
  stop(): void;
}

export type TranscriptDebounceOptions =
  | number
  | {
      debounceMs?: number;
      maxWaitMs?: number;
    };

export interface TranscriptRetryOwnerRegistry {
  create(
    syncs: Map<string, TranscriptInvalidator>,
    key: string,
    source: TranscriptRetrySource,
    pass: () => Promise<void>,
    debounceMs: TranscriptDebounceOptions,
  ): TranscriptInvalidator;
  drain(): void;
  stop(): void;
}

export type TranscriptCandidate = {
  filePath: string;
  projectPath: string;
  projectExists: boolean;
};

export type TranscriptChoice =
  | { action: "skip"; reason: string }
  | { action: "accept"; supersededFilePath?: string };

export type SessionEventLike = {
  sessionId: string;
  filePath: string;
  projectPath: string;
  workflowRunId?: string;
};

export type TranscriptDirEventLike = {
  sessionId: string;
  filePath: string;
  projectHash?: string;
};

export interface DirEventWatcherLike {
  on(event: "ready", listener: () => void): unknown;
  on(
    event: "session",
    listener: (event: TranscriptDirEventLike) => void,
  ): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  start(): void;
  stop(): void;
}

export type CursorTranscriptEventLike = {
  sessionId: string;
  filePath: string;
};

export type CursorDatabaseEventLike = {
  dbPath: string;
  sessionId: string;
  workspacePath: string;
};

export type TranscriptWatcherHandoffHost = {
  isAuthExpired(): boolean;
  isSyncPaused(): boolean;
  log(message: string): void;
  logError(message: string, error: unknown): void;
  onWatcherEvent(timestamp: number): void;
  retryOwners: TranscriptRetryOwnerRegistry;
  debounceMs: TranscriptDebounceOptions;
  opencodeDbPath(): string;
  scopeRefusal(projectPath: string | null, launched?: boolean): string | null;
  launchedTranscript(sessionId: string, filePath?: string): boolean | undefined;
  findWorkspacePathForCursorConversation(
    sessionId: string,
  ): Promise<string | null>;
  cursorTranscriptSessionId(filePath: string): string;
  resolveTranscriptProjectPath(filePath: string, projectDir: string): string;
  directoryExists(dirPath: string): boolean;
  chooseSessionTranscript(
    incoming: TranscriptCandidate,
    current?: TranscriptCandidate,
  ): TranscriptChoice;
  onClaudeActivity?(): void;
  onWorkflowSnapshot(
    filePath: string,
    sessionId: string,
    workflowRunId: string,
    projectPath: string,
  ): void;
  onLiveWorkflowFile(filePath: string, projectPath: string): void;
  onLearnSessionFile(sessionId: string, filePath: string): void;
  syncClaudeTranscript(
    filePath: string,
    sessionId: string,
    projectPath: string,
    parentConversationId?: string,
  ): Promise<void>;
  syncCursorTranscript(filePath: string, sessionId: string): Promise<void>;
  syncCursorDatabase(
    dbPath: string,
    sessionId: string,
    workspacePath: string,
  ): Promise<void>;
};

export type TranscriptUplinkBridge = {
  start?(): Promise<void>;
  submit(
    write: TranscriptAppendWrite,
    signal: AbortSignal,
  ): Promise<TranscriptSubmission>;
  waitForReplay(conversationId: string, signal: AbortSignal): Promise<void>;
  close?(): Promise<void>;
};

export type IngestEnqueueCommand = {
  readonly source: IngestTranscriptSource;
  readonly client: string;
  readonly key: string;
  readonly session_id: string;
  readonly file_path: string;
  readonly project_path?: string;
};

export type TranscriptUplinkEvent =
  | {
      readonly kind: "detach";
      readonly message: string;
      readonly spoolPath?: string;
    }
  | { readonly kind: "report"; readonly message: string };

export type TranscriptIngestOptions = {
  uplink?: TranscriptUplinkBridge;
  bridgeLimits?: HandlerLimits;
  commandLimits?: HandlerLimits;
  host?: TranscriptWatcherHandoffHost;
};

export interface TranscriptIngestFacade {
  submitWrite(
    write: TranscriptAppendWrite,
    signal?: AbortSignal,
  ): Promise<TranscriptSubmission>;
  waitForReplay(conversationId: string, signal?: AbortSignal): Promise<void>;
  attachBusUplink(
    sync: Pick<TranscriptUplinkSyncTarget, "setTranscriptUplink">,
    report: (error: Error) => void,
    signal?: AbortSignal,
  ): Promise<void>;
  enqueue(command: IngestEnqueueCommand, signal?: AbortSignal): Promise<void>;
  drain(signal?: AbortSignal): Promise<void>;
  stop(key?: string, signal?: AbortSignal): Promise<void>;
  handleClaudeSessionEvent(event: SessionEventLike): void;
  findClaudeSync(filePath: string): TranscriptInvalidator | undefined;
  scheduleClaudeTranscript(
    filePath: string,
    sessionId: string,
    projectPath: string,
    syncs?: Map<string, TranscriptInvalidator>,
  ): TranscriptInvalidator;
  handleTranscriptFileEvent(
    event: { sessionId: string; filePath: string },
    label: string,
    client: string,
    findWorkspacePath: () => Promise<string | null>,
    pass: () => Promise<void>,
    syncs?: Map<string, TranscriptInvalidator>,
  ): Promise<void>;
  handleCursorTranscriptEvent(
    event: CursorTranscriptEventLike,
    syncs?: Map<string, TranscriptInvalidator>,
  ): Promise<void>;
  syncStaleCursorTranscript(filePath: string): Promise<void>;
  handleCursorDatabaseEvent(
    event: CursorDatabaseEventLike,
    syncs?: Map<string, TranscriptInvalidator>,
  ): void;
  registerDirWatcher(
    watcher: DirEventWatcherLike,
    label: string,
    pass: (event: TranscriptDirEventLike) => Promise<unknown>,
    watchers: DirEventWatcherLike[],
  ): void;
  stopAllSyncs(): void;
  dispose(): Promise<void>;
}
