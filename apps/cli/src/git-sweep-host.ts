import type { ConversationCache } from "./daemon-commands/dependencies.js";
import type { Config } from "./config/types.js";
import type { SyncService } from "./syncService.js";
import type { CloudAgentRegistry } from "./cloudAgents/index.js";

export type GitSweepHost = {
  currentHeartbeatSessions: () => string[];
  getAuthToken: () => string | null;
  getSiteUrl: () => string | null;
  readConfig: () => Config | null;
  readConversationCache: () => ConversationCache;
  runBounded: <T>(
    items: T[],
    concurrency: number,
    fn: (item: T) => Promise<void>,
    label?: string,
  ) => Promise<void>;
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

let boundHost: GitSweepHost | null = null;

export function bindGitSweepHost(host: GitSweepHost): void {
  boundHost = host;
}

export function gitSweepHost(): GitSweepHost {
  if (!boundHost) throw new Error("git sweeps used before the daemon bound it");
  return boundHost;
}
