import path from "node:path";
import { ownedExecutionCwdFor } from "./execution/index.js";
import type {
  CachedSessionProcess,
  ManagedSessionCatalogRow,
  SessionFileEntry,
  SessionProcessHost,
  SessionProcessLogLevel,
  SessionTeardownLiveResult,
} from "@codecast/session-process";
import {
  LOCAL_AGENT_CLIENTS,
  type AgentClientId,
} from "@codecast/agent-clients/agentClients";
import {
  extractCodexCwd,
  extractCodexSessionMetadata,
  TRAILING_UUID_JSONL_RE,
} from "./codexSessionMeta.js";
import type { SessionFileInfo } from "./daemon-commands/dependencies.js";
import { extractCwd } from "./parser.js";
import { ProcessCwdCache } from "./processCwdCache.js";
import { terminalProgramOf, terminalProgramOnTty } from "./processEnv.js";
import { ScanCancelled, yieldScanBatch } from "./scanBatch.js";
import {
  argvSessionId,
  choosePreferredCodexCandidate,
  classifyProcessOwnership,
  hasCodexSessionFileOpen,
  isHookRegistration,
  isRecognizedAgentComm,
  isResumeInvocation,
  judgeProcessIdentity,
  planSessionTeardown,
  processDeclaredSessionId,
  processStartSecFromEtime,
  registeredTerminalFor,
  registrationPredatesProcess,
  registrySupersedesCachedPid,
  shortId,
} from "./sessionProcessMatcher.js";
import { classifyTmuxLiveness } from "./tmuxLiveness.js";
import { daemonWorkersEnabled } from "./workers/bridge.js";
import { visitScan } from "./workers/scanClient.js";
import type { ScanJob, ScanRow } from "./workers/scanTypes.js";

export type SessionProcessHostBindings = {
  configDir: string;
  platform: string;
  safeEnv: NodeJS.ProcessEnv;
  log: (message: string, level?: SessionProcessLogLevel) => void;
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
  normalizeTty: (tty: string) => string;
  isStaleLaunchToken: (token: string) => boolean;
  pidsWithFileOpen: (filePath: string) => Promise<number[]>;
  isDaemonGuessForSubagent: (reg: unknown, jsonlPath: string | null) => boolean;
  findSessionJsonlPath: (sessionId: string) => string | null;
  readFileHeadLines: (filePath: string) => string;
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
  cwdMatchCandidates: SessionProcessHost["cwdMatchCandidates"];
  processCache: Map<string, CachedSessionProcess>;
  deadClaims: Map<string, unknown>;
  ownership: {
    isSessionFileIndexReady: () => boolean;
    sessionFileIndexHome: () => string;
    sessionFileIndexGeneration: () => number;
    getCodexRolloutPath: (sessionId: string) => string | undefined;
    hasCodexRolloutPath: (sessionId: string) => boolean;
    getSessionFileInfo: (sessionId: string) => SessionFileInfo | undefined;
    ensureSessionFileIndex: () => Promise<void>;
    findSessionFile: (sessionId: string) => SessionFileInfo | null;
    freshSessionObservation: (
      sessionId: string,
      codexOnly: boolean,
    ) => Promise<SessionFileInfo | null>;
    learnSessionFile: (sessionId: string, file: SessionFileInfo) => void;
    readCodexSessionMetaHead: (filePath: string) => string;
    readCodexSessionMetaHeadAsync: (filePath: string) => Promise<string>;
    runBounded: <T>(
      items: T[],
      concurrency: number,
      fn: (item: T) => Promise<void>,
      label?: string,
    ) => Promise<void>;
  };
  teardown: {
    validateTmuxTarget: (target: string) => boolean;
    getTmuxSessionOption: (
      sessionName: string,
      option: string,
    ) => Promise<string | null>;
    killTmuxSessionAndTree: (sessionName: string) => Promise<void>;
    reapPidTree: (pid: number) => Promise<number>;
    isPidAlive: (pid: number) => boolean;
    detectSessionAgentType: (sessionId: string) => string;
    buildReverseConversationCache: (
      cache: Record<string, string>,
    ) => Record<string, string>;
    startedSessionTmuxFor: (
      conversationId: string,
    ) => { tmuxSession: string; projectPath?: string } | undefined;
    persistedAppServerCwdFor: (conversationId: string) => string | undefined;
    claudeSdkCwdFor: (conversationId: string) => string | undefined;
    forgetClaudeSdkSession: (conversationId: string) => Promise<void>;
    teardownConversationBackendsLive: (
      conversationId: string,
      opts: {
        interruptActiveTurn: boolean;
        keepSdkBinding?: boolean;
        keepCodexResume?: boolean;
        keepTurnClaims?: boolean;
      },
    ) => Promise<SessionTeardownLiveResult>;
    forgetProcessExecutionConversation: (
      conversationId: string,
    ) => Promise<void> | void;
    markSessionCompletedAndStopStatus: (
      conversationId: string,
      threadId: string,
    ) => void;
    sendStoppedAgentStatus: (conversationId: string, sessionId: string) => void;
    tmuxPaneCwd: (target: string) => Promise<string | undefined>;
    reapOrphanEngines: (sessionId: string) => Promise<void>;
    clearSessionTrackingForKill: (sessionId: string | null | undefined) => void;
    clearSessionRuntimeTracking: (sessionId: string) => void;
    clearConversationDeliveryAndResumeState: (
      conversationId: string,
      sessionId: string | undefined,
      context: string,
    ) => Promise<void>;
    releaseSessionMadeWorktrees: (
      sessionId: string,
      cwd: string,
    ) => Promise<unknown>;
    releaseSessionWorktree: (
      cwd: string,
      conversationId: string,
    ) => Promise<{ action: string; reason?: string }>;
    resumeSessionCache: Map<string, string>;
    paneFollowsFleetAccount: (paneNames: Set<string>) => {
      matched: boolean;
      followsFleet: boolean;
    };
  };
};

const localClientBinaries = new Map<string, string>(
  Object.entries(LOCAL_AGENT_CLIENTS).map(([id, descriptor]) => [
    id,
    descriptor.binary,
  ]),
);

const localAgentClientIds = Object.keys(LOCAL_AGENT_CLIENTS);

async function walkCodexRollouts(home: string): Promise<Map<string, string[]>> {
  const files = new Map<string, string[]>();
  const job: ScanJob = {
    name: "walk",
    root: path.join(home, ".codex", "sessions"),
    policy: { files: "jsonl" },
    stats: false,
    requireComplete: true,
  };
  const apply = (rows: ScanRow[]) => {
    for (const row of rows) {
      if (row.type === "file") {
        const id = row.name.match(TRAILING_UUID_JSONL_RE)?.[1];
        if (id) files.set(id, [...(files.get(id) ?? []), row.path]);
      }
    }
  };
  if (daemonWorkersEnabled()) await visitScan(job, apply);
  else {
    const { scanPages } = await import("./workers/scanJobs.js");
    for await (const rows of scanPages(job)) {
      apply(rows);
      await yieldScanBatch();
    }
  }
  return files;
}

export function buildSessionProcessHost(
  bindings: SessionProcessHostBindings,
): SessionProcessHost {
  const cwdCache = new ProcessCwdCache(async (pids) => {
    try {
      const { stdout } = await bindings.execFile(
        "lsof",
        ["-a", "-d", "cwd", "-p", pids.join(","), "-F", "pn"],
        {
          timeout: 15_000,
          killSignal: "SIGKILL",
          maxBuffer: 4 * 1024 * 1024,
          env: bindings.safeEnv,
        },
      );
      return String(stdout);
    } catch (err) {
      const partial = String((err as { stdout?: unknown })?.stdout ?? "");
      if (partial) return partial;
      throw err;
    }
  });

  return {
    configDir: bindings.configDir,
    homeDir: () => process.env.HOME || "",
    platform: bindings.platform,
    safeEnv: bindings.safeEnv,
    log: bindings.log,
    shortId,
    execCommand: bindings.execCommand,
    execFile: bindings.execFile,
    hasTmux: bindings.hasTmux,
    tmuxExec: bindings.tmuxExec,
    findTmuxPaneForTty: bindings.findTmuxPaneForTty,
    findTmuxSessionsById: bindings.findTmuxSessionsById,
    isTmuxSessionMissingError: bindings.isTmuxSessionMissingError,
    classifyTmuxLiveness,
    isRecognizedAgentComm,
    normalizeTty: bindings.normalizeTty,
    terminalProgramOf,
    terminalProgramOnTty,
    argvSessionId,
    processStartSecFromEtime,
    processDeclaredSessionId,
    judgeProcessIdentity,
    registrationPredatesProcess,
    registeredTerminalFor,
    registrySupersedesCachedPid,
    isStaleLaunchToken: bindings.isStaleLaunchToken,
    agentBinaryFor: (agentType) =>
      localClientBinaries.get(agentType) ?? agentType,
    isResumeInvocation: (agentType, line) =>
      isResumeInvocation(agentType as AgentClientId, line),
    hasCodexSessionFileOpen,
    choosePreferredCodexCandidate,
    findCursorCliChat: async (home, sessionId) => {
      const { findCursorCliChat } =
        await import("./workers/cursorObservation.js");
      return findCursorCliChat(home, sessionId);
    },
    pidsWithFileOpen: bindings.pidsWithFileOpen,
    isDaemonGuessForSubagent: bindings.isDaemonGuessForSubagent,
    findSessionJsonlPath: bindings.findSessionJsonlPath,
    readFileHeadLines: bindings.readFileHeadLines,
    extractCwd,
    extractCodexCwd: (content) => extractCodexCwd(content) ?? null,
    cwdMatchCandidates: bindings.cwdMatchCandidates,
    lsofCwds: (pids) => cwdCache.cwds(pids),
    sessionRegistryProcessAlive: bindings.sessionRegistryProcessAlive,
    hasManagedHeartbeat: bindings.hasManagedHeartbeat,
    ensureManagedHeartbeat: bindings.ensureManagedHeartbeat,
    readConversationCache: bindings.readConversationCache,
    registerManagedSession: bindings.registerManagedSession,
    listManagedSessions: bindings.listManagedSessions,
    isInWakeGrace: bindings.isInWakeGrace,
    ownsCodexThread: bindings.ownsCodexThread,
    isHookRegistration,
    killProcess: (pid, signal) => process.kill(pid, signal),
    processCache: bindings.processCache,
    deadClaims: bindings.deadClaims,
    ownership: {
      isSessionFileIndexReady: bindings.ownership.isSessionFileIndexReady,
      sessionFileIndexHome: bindings.ownership.sessionFileIndexHome,
      sessionFileIndexGeneration: bindings.ownership.sessionFileIndexGeneration,
      getCodexRolloutPath: bindings.ownership.getCodexRolloutPath,
      hasCodexRolloutPath: bindings.ownership.hasCodexRolloutPath,
      getSessionFileEntry: (sessionId): SessionFileEntry | undefined => {
        const entry = bindings.ownership.getSessionFileInfo(sessionId);
        return entry
          ? {
              path: entry.path,
              agentType: entry.agentType,
              learn: () =>
                bindings.ownership.learnSessionFile(sessionId, entry),
            }
          : undefined;
      },
      ensureSessionFileIndex: bindings.ownership.ensureSessionFileIndex,
      findSessionFile: bindings.ownership.findSessionFile,
      freshSessionObservation: async (
        sessionId,
        codexOnly,
      ): Promise<SessionFileEntry | null> => {
        const entry = await bindings.ownership.freshSessionObservation(
          sessionId,
          codexOnly,
        );
        return entry
          ? {
              path: entry.path,
              agentType: entry.agentType,
              learn: () =>
                bindings.ownership.learnSessionFile(sessionId, entry),
            }
          : null;
      },
      readCodexSessionMetaHead: bindings.ownership.readCodexSessionMetaHead,
      readCodexSessionMetaHeadAsync:
        bindings.ownership.readCodexSessionMetaHeadAsync,
      extractCodexSessionMetadata,
      classifyProcessOwnership,
      walkCodexRollouts,
      createScanCancelledError: (message) => new ScanCancelled(message),
      runBounded: bindings.ownership.runBounded,
    },
    teardown: {
      localAgentClientIds,
      validateTmuxTarget: bindings.teardown.validateTmuxTarget,
      getTmuxSessionOption: bindings.teardown.getTmuxSessionOption,
      killTmuxSessionAndTree: bindings.teardown.killTmuxSessionAndTree,
      reapPidTree: bindings.teardown.reapPidTree,
      isPidAlive: bindings.teardown.isPidAlive,
      detectSessionAgentType: bindings.teardown.detectSessionAgentType,
      buildReverseConversationCache:
        bindings.teardown.buildReverseConversationCache,
      startedSessionTmuxFor: bindings.teardown.startedSessionTmuxFor,
      persistedAppServerCwdFor: bindings.teardown.persistedAppServerCwdFor,
      claudeSdkCwdFor: bindings.teardown.claudeSdkCwdFor,
      ownedCwdFor: ownedExecutionCwdFor,
      forgetClaudeSdkSession: bindings.teardown.forgetClaudeSdkSession,
      teardownConversationBackendsLive:
        bindings.teardown.teardownConversationBackendsLive,
      forgetProcessExecutionConversation:
        bindings.teardown.forgetProcessExecutionConversation,
      markSessionCompletedAndStopStatus:
        bindings.teardown.markSessionCompletedAndStopStatus,
      sendStoppedAgentStatus: bindings.teardown.sendStoppedAgentStatus,
      tmuxPaneCwd: bindings.teardown.tmuxPaneCwd,
      reapOrphanEngines: bindings.teardown.reapOrphanEngines,
      clearSessionTrackingForKill:
        bindings.teardown.clearSessionTrackingForKill,
      clearSessionRuntimeTracking:
        bindings.teardown.clearSessionRuntimeTracking,
      clearConversationDeliveryAndResumeState:
        bindings.teardown.clearConversationDeliveryAndResumeState,
      releaseSessionMadeWorktrees:
        bindings.teardown.releaseSessionMadeWorktrees,
      releaseSessionWorktree: bindings.teardown.releaseSessionWorktree,
      resumeSessionCache: bindings.teardown.resumeSessionCache,
      paneFollowsFleetAccount: bindings.teardown.paneFollowsFleetAccount,
      planSessionTeardown,
    },
  };
}
