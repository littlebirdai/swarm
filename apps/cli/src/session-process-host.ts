import type {
  CachedSessionProcess,
  ManagedSessionCatalogRow,
  SessionProcessHost,
  SessionProcessLogLevel,
} from "@codecast/session-process";
import {
  LOCAL_AGENT_CLIENTS,
  type AgentClientId,
} from "@codecast/agent-clients/agentClients";
import { extractCodexCwd } from "./codexSessionMeta.js";
import { extractCwd } from "./parser.js";
import { ProcessCwdCache } from "./processCwdCache.js";
import { terminalProgramOf, terminalProgramOnTty } from "./processEnv.js";
import {
  argvSessionId,
  choosePreferredCodexCandidate,
  hasCodexSessionFileOpen,
  isRecognizedAgentComm,
  isResumeInvocation,
  judgeProcessIdentity,
  processDeclaredSessionId,
  processStartSecFromEtime,
  registeredTerminalFor,
  registrationPredatesProcess,
  registrySupersedesCachedPid,
  shortId,
} from "./sessionProcessMatcher.js";
import { classifyTmuxLiveness } from "./tmuxLiveness.js";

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
  registeredTmuxBySession: Map<string, string>;
  deadClaims: Map<string, unknown>;
};

const localClientBinaries = new Map<string, string>(
  Object.entries(LOCAL_AGENT_CLIENTS).map(([id, descriptor]) => [
    id,
    descriptor.binary,
  ]),
);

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
    processCache: bindings.processCache,
    registeredTmuxBySession: bindings.registeredTmuxBySession,
    deadClaims: bindings.deadClaims,
  };
}
