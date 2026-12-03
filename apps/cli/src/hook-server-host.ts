import { type ProcRow } from "./processTable.js";
import type { PersistedAppServerThreadRecord } from "./transcript-pass-state.js";
import type {
  ConversationCache,
  ClaudeSessionInfo,
} from "./daemon-commands/dependencies.js";
import type { AgentClientId } from "@codecast/agent-clients/agentClients";
import type * as http from "http";
import type { ConversationProjectInfo } from "./resumePlacement.js";
import type { SyncService } from "./syncService.js";
import type { SessionProcessFacade } from "@codecast/session-process";
import type { Config } from "./config/types.js";
import type { KeystrokeInference } from "./keystrokeInference.js";
import type { PendingStatusPayload } from "./agent-status-send.js";

export type ReapPlan = { roots: number[]; targets: ProcRow[] };

export type HookServerHost = {
  conversationResumeFailures: () => Map<
    string,
    {
      count: number;
      lastFailure: number;
    }
  >;
  detectSessionAgentType: (sessionId: string) => AgentClientId;
  findSessionProcess: (
    sessionId: string,
    agentType?: AgentClientId,
  ) => Promise<ClaudeSessionInfo | null>;
  getAuthToken: () => string | null;
  getSiteUrl: () => string | null;
  hibernatedSessions: () => Set<string>;
  hookServer: () => http.Server<
    typeof http.IncomingMessage,
    typeof http.ServerResponse
  > | null;
  setHookServer: (
    value: http.Server<
      typeof http.IncomingMessage,
      typeof http.ServerResponse
    > | null,
  ) => void;
  isSupersededAppServerSession: (
    sessionId: string,
    conversationId?: string | undefined,
    live?: ReadonlyMap<string, string>,
    persisted?: ReadonlyMap<string, PersistedAppServerThreadRecord>,
    cache?: Record<string, string> | null | undefined,
    reverse?: Readonly<Record<string, string>>,
  ) => boolean;
  keystrokeInference: () => KeystrokeInference;
  killTmuxSessionAndTree: (
    tmuxSession: string,
    reason?: string,
  ) => Promise<void>;
  observePaneInput: (target: string, bytes: ArrayLike<number>) => void;
  readConfig: () => Config | null;
  readConversationCache: () => ConversationCache;
  registryRegistrationFor: (sessionId: string) => unknown;
  resolveResumeCwdOrRefuse: (opts: {
    recordedCwd?: string;
    cwdOverride?: string;
    conversationId?: string;
    projectInfo?: ConversationProjectInfo | null;
  }) => Promise<string | null>;
  serializeSessionStatus: (
    sessionId: string,
    write: () => Promise<boolean>,
    kind?: "status" | "stamp",
    payload?: PendingStatusPayload,
    acknowledgmentTimeoutMs?: number,
  ) => Promise<boolean>;
  sessionProcessService: () => SessionProcessFacade;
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
  tmuxSessionReapPlan: (tmuxSession: string) => Promise<
    ReapPlan & {
      panePids: number[];
      server?: string;
      serverPid?: number;
      sideSessions: string[];
      complete: boolean;
    }
  >;
  typedLaunchLine: (command: string) => string;
  validateTmuxTarget: (target: string) => boolean;
};

let boundHost: HookServerHost | null = null;

export function bindHookServerHost(host: HookServerHost): void {
  boundHost = host;
}

export function hookServerHost(): HookServerHost {
  if (!boundHost)
    throw new Error("the hook server used before the daemon bound it");
  return boundHost;
}
