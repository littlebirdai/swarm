import type { AgentClientId } from "@codecast/agent-clients/agentClients";
import {
  startedSessionTmux,
  sessionProcessCache,
} from "./transcript-pass-state.js";
import { matchStartedConversation } from "./sessionProcessMatcher.js";
import { log } from "./daemon-log.js";
import type {
  ConversationCache,
  GitInfo,
} from "./daemon-commands/dependencies.js";
import { passHost } from "./transcript-pass-host.js";

// Bind a daemon-launched agent's first transcript to its start_session stub:
// find the live process's tmux pane and match it against the pending started
// conversations; fall back to a unique cwd match only when no process is found
// (a process in a tmux we did not start belongs to someone else).
export async function matchStartedStub(
  client: AgentClientId,
  sessionId: string,
  projectPath: string | undefined,
): Promise<{ conversationId: string } | null> {
  if (startedSessionTmux.size === 0) return null;
  const entries = Array.from(startedSessionTmux.entries()).filter(
    ([, entry]) => entry.agentType === client,
  );
  if (entries.length === 0) return null;
  const assigned = matchStartedConversation(entries, { sessionId });
  if (assigned) {
    log(
      `Matched ${client} session ${sessionId.slice(0, 8)} to conversation ${assigned.slice(0, 12)} via assigned session id`,
    );
    return { conversationId: assigned };
  }
  const proc = await passHost()
    .findSessionProcess(sessionId, client)
    .catch(() => null);
  let tmuxSessionName: string | null = null;
  if (proc) {
    tmuxSessionName =
      sessionProcessCache.get(sessionId)?.tmuxTarget?.split(":")[0] ?? null;
    if (!tmuxSessionName) {
      const tmuxPane = await passHost().findTmuxPaneForTty(proc.tty);
      if (tmuxPane) {
        tmuxSessionName = tmuxPane.split(":")[0];
        passHost().cacheSessionProcess(sessionId, proc, tmuxPane);
      }
    }
  }
  const conversationId = matchStartedConversation(entries, {
    sessionId: client === "claude" ? sessionId : undefined,
    tmuxSessionName,
    projectPath: proc ? null : projectPath,
  });
  if (!conversationId) return null;
  log(
    `Matched ${client} session ${sessionId.slice(0, 8)} to conversation ${conversationId.slice(0, 12)} via ${tmuxSessionName ? `tmux ${tmuxSessionName}` : "projectPath fallback"}`,
  );
  return { conversationId };
}

// Take over a matched started stub: map the session to it, tell the server
// its real session id and cwd, and hand its pane's heartbeat to the session.
// The stub was created (from the web, say) before the session existed, so its
// stored path is a guess; the binding reconciles project_path and git_root to
// where the session really runs. A caller that already read the cwd's git
// facts passes them, since a read is eight git processes.
export async function adoptStartedStub(
  client: AgentClientId,
  conversationId: string,
  sessionId: string,
  projectPath: string | undefined,
  conversationCache: ConversationCache,
  knownGitInfo?: GitInfo,
): Promise<string> {
  const tmuxEntry = startedSessionTmux.get(conversationId);
  conversationCache[sessionId] = conversationId;
  passHost().saveConversationCache(conversationCache);
  const gitInfo =
    knownGitInfo ??
    (projectPath ? await passHost().getGitInfo(projectPath) : undefined);
  void passHost().pushSessionIdBinding(
    conversationId,
    sessionId,
    projectPath || undefined,
    gitInfo?.repoRoot || gitInfo?.root,
    gitInfo?.remoteUrl,
  );
  if (tmuxEntry) {
    passHost().registerManagedStartedSession(
      conversationId,
      sessionId,
      tmuxEntry.tmuxSession,
    );
    if (tmuxEntry.sessionId && tmuxEntry.sessionId !== sessionId) {
      passHost().stopManagedSessionHeartbeat(tmuxEntry.sessionId);
    }
  }
  passHost().deleteStartedSession(conversationId);
  log(
    `Linked ${client} session ${sessionId.slice(0, 8)} to started conversation ${conversationId.slice(0, 12)}`,
  );
  return conversationId;
}
