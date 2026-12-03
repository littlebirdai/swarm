import {
  appServerThreads,
  sessionProcessCache,
  startedSessionTmux,
  persistedAppServerThreads,
  appServerConversations,
} from "./transcript-pass-state.js";
import { type ResourceProcess } from "@codecast/machines/systemResources";
import { turnClaims } from "./stale-session-revive.js";
import { type AppServerThreadEntry } from "./codexTurnRecovery.js";
import {
  killProcessTree,
  snapshotProcessTableAsync,
  type ProcRow,
} from "./processTable.js";
import { shortId } from "./sessionProcessMatcher.js";
import { captureProcessSnapshot } from "./resourceMonitor.js";
import { processesStartedOutside } from "./systemResources.js";
import { tmuxEnvNamesSession } from "./processEnv.js";
import { isCodecastCreatedTmuxName } from "./resumeCommand.js";
import { log } from "./daemon-log.js";
import { heartbeatHost } from "./heartbeat-host.js";
import {
  removeAppServerThreadRegistration,
  findActiveTurnForThread,
  codexPermissionPollers,
  codexPermissionRunning,
} from "./app-server-registry.js";
import {
  settlePersistedAppServerConversation,
  forgetPersistedAppServerConversation,
} from "./app-server-persistence.js";

/**
 * Tear down EVERY live backend bound to a conversation, regardless of agent type.
 *
 * A conversation must own exactly one backend. A cross-agent reconfigure
 * (Codex <-> Claude, allowed pre-first-message) or a same-agent restart enqueues
 * a fresh start_session. The Codex start registers an app-server thread and
 * returns BEFORE the tmux kill-before-create block, so without this a later
 * Claude start would leave the Codex thread alive alongside the new tmux (and
 * vice-versa) -- a split-brain where two agents answer one conversation, the
 * first user turn is stranded on the loser, and an orphan welcome-screen pane is
 * left behind (ct-33497).
 *
 * Dependencies are injected so this is unit-testable without a real tmux /
 * app-server. Server-side status is intentionally left to callers: kill_session
 * marks the session completed; start_session is about to re-register and claim.
 */
export async function teardownConversationBackends(
  conversationId: string,
  deps: {
    appServerConversations: Map<string, string>;
    appServerThreads: Map<string, AppServerThreadEntry>;
    startedTmux: {
      get(conversationId: string): { tmuxSession: string } | undefined;
    };
    killTmuxTree: (tmuxSession: string) => Promise<void>;
    deleteStarted: (conversationId: string) => void;
    stopHeartbeat: (sessionId: string) => void;
    forgetPersisted: (conversationId: string) => void;
    isValidTmuxTarget?: (target: string) => boolean;
    interruptActiveTurn?: (threadId: string) => Promise<void>;
    onLog?: (message: string) => void;
    // Escape already falls back here. Teardown used to miss it, so a Codex
    // thread that survived a daemon restart (or a dropped live map) kept
    // answering after an in-place agent switch (ct-51691).
    persistedThreadId?: string;
  },
): Promise<{
  killedAppServer: boolean;
  killedTmux: boolean;
  appServerThreadId?: string;
}> {
  let killedAppServer = false;
  let killedTmux = false;

  // 1. App-server agent (Codex) thread.
  const appServerThreadId =
    deps.appServerConversations.get(conversationId) ?? deps.persistedThreadId;
  if (appServerThreadId) {
    if (deps.interruptActiveTurn) {
      try {
        await deps.interruptActiveTurn(appServerThreadId);
      } catch {}
    }
    removeAppServerThreadRegistration(
      deps.appServerThreads,
      deps.appServerConversations,
      conversationId,
      appServerThreadId,
    );
    deps.forgetPersisted(conversationId);
    deps.stopHeartbeat(appServerThreadId);
    killedAppServer = true;
    deps.onLog?.(
      `[REMOTE] Tore down app-server thread ${appServerThreadId.slice(0, 8)} for conversation ${conversationId.slice(0, 12)}`,
    );
  }

  // 2. tmux-backed agent (Claude/Cursor/Gemini). The registry holds whatever
  //    agent was last started, so this kills a different-typed tmux too.
  const started = deps.startedTmux.get(conversationId);
  if (
    started &&
    (deps.isValidTmuxTarget
      ? deps.isValidTmuxTarget(started.tmuxSession)
      : true)
  ) {
    await deps.killTmuxTree(started.tmuxSession);
    deps.deleteStarted(conversationId);
    killedTmux = true;
    deps.onLog?.(
      `[REMOTE] Tore down started tmux ${started.tmuxSession} (+process tree) for conversation ${conversationId.slice(0, 12)}`,
    );
  }

  return { killedAppServer, killedTmux, appServerThreadId };
}

/** Bind {@link teardownConversationBackends} to the daemon's live globals. */
export async function teardownConversationBackendsLive(
  conversationId: string,
  opts: {
    interruptActiveTurn?: boolean;
    keepSdkBinding?: boolean;
    keepCodexResume?: boolean;
    keepTurnClaims?: boolean;
  } = {},
): Promise<{
  killedAppServer: boolean;
  killedTmux: boolean;
  killedSdk?: string;
  appServerThreadId?: string;
}> {
  // Every caller stops the conversation on purpose (a kill, an agent switch, a
  // restart, a move): no turn of it is codecast's to continue. Released before
  // anything stops, so a host reported gone cannot race a resume. The one
  // exception restarts a pane to carry a recovery continue (keepTurnClaims):
  // that continue IS the claim's resume, and its attempt must keep counting.
  if (!opts.keepTurnClaims) turnClaims().releaseConversation(conversationId);
  // A cloud agent has no pane to kill; stopping it cancels its running turn.
  if (opts.interruptActiveTurn)
    heartbeatHost().cloudAgents().interruptInBackground(conversationId);
  // A Claude SDK host is stopped, and its binding dropped: whatever runs the
  // conversation next (a new start, another agent) is not this host. A kill
  // keeps it (keepSdkBinding), so a Restart or an account recycle resumes on the
  // SDK backend; the resume gate keeps a killed conversation down.
  const sdkSession = heartbeatHost()
    .claudeSdkBackend()
    ?.sessionFor(conversationId);
  if (sdkSession) {
    await heartbeatHost()
      .claudeSdkBackend()!
      .stop(conversationId, { forget: !opts.keepSdkBinding })
      .catch((err) =>
        log(
          `[claude-sdk] stop failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
    heartbeatHost().stopManagedSessionHeartbeat(sdkSession);
    log(
      `[REMOTE] Tore down Claude SDK host ${sdkSession.slice(0, 8)} for conversation ${conversationId.slice(0, 12)}`,
    );
  }
  const persisted = persistedAppServerThreads.get(conversationId);
  const torn = await teardownConversationBackends(conversationId, {
    appServerConversations,
    appServerThreads,
    startedTmux: startedSessionTmux,
    killTmuxTree: heartbeatHost().killTmuxSessionAndTree,
    deleteStarted: heartbeatHost().deleteStartedSession,
    stopHeartbeat: heartbeatHost().stopManagedSessionHeartbeat,
    // A kill keeps a Codex thread's saved record, as it keeps the SDK binding:
    // that record is the only way the thread comes back. A message queued after
    // the kill revives the conversation on the server, and delivery resumes the
    // thread from this record; without it the message retried every 5 minutes
    // forever (four ads-portfolio threads, 228 retries, 2026-11-11). Settled, so
    // the recovery sweep never continues the interrupted turn on its own.
    forgetPersisted: opts.keepCodexResume
      ? settlePersistedAppServerConversation
      : forgetPersistedAppServerConversation,
    isValidTmuxTarget: heartbeatHost().validateTmuxTarget,
    persistedThreadId: persisted?.threadId,
    interruptActiveTurn: opts.interruptActiveTurn
      ? async (threadId: string) => {
          const codexAppServerInstance =
            heartbeatHost().codexAppServerInstance();
          if (!codexAppServerInstance?.running) return;
          const activeTurnId =
            findActiveTurnForThread(threadId) ?? persisted?.activeTurnId;
          if (activeTurnId)
            await codexAppServerInstance.turnInterrupt(threadId, activeTurnId);
        }
      : undefined,
    onLog: log,
  });
  // Once more after the stop: a hook from the dying process (a tool call
  // posted in the same second) could have reopened it.
  if (!opts.keepTurnClaims) turnClaims().releaseConversation(conversationId);
  return sdkSession ? { ...torn, killedSdk: sdkSession } : torn;
}

/**
 * Stop EVERY local backend for a session so nothing keeps running on this
 * machine: the started tmux + app-server thread (teardownConversationBackendsLive),
 * the live process tree, the auto-resume tmux (resumeSessionCache), any zombie
 * cc-resume tmux still matching the session id, and the per-session heartbeat +
 * caches. Best-effort and idempotent. Shared by kill_session and move_to_device:
 * an auto-resumed copy lives in resumeSessionCache (a `cc-resume-*` tmux), which
 * teardownConversationBackendsLive alone does NOT reap — leaving it alive after a
 * move is exactly the split-brain where the local machine keeps answering.
 */
// What a session started outside its agent's tree (tmux panes it created,
// jobs it backgrounded) and is still running. The agent's own tree stops with
// the agent; these do not, so a move stops them explicitly.
export async function sessionProcessesOutsideTree(
  sessionId: string,
): Promise<ResourceProcess[]> {
  const snapshot = await captureProcessSnapshot();
  const live = new Map<string, number>();
  for (const [id, info] of sessionProcessCache) live.set(id, info.pid);
  return processesStartedOutside(snapshot, live, sessionId);
}

// The tmux sessions the agent created: tmux copied its id into their
// environment (ensureTmuxCarriesSessionIds). A pane's shell is often a system
// binary whose environment cannot be read, so the session itself is closed.
export async function tmuxSessionsCreatedBy(
  sessionId: string,
): Promise<string[]> {
  let names: string[];
  try {
    names = (
      await heartbeatHost().tmuxExec(
        ["list-sessions", "-F", "#{session_name}"],
        {
          timeout: 3000,
        },
      )
    ).stdout
      .split("\n")
      .filter(Boolean);
  } catch {
    return [];
  }
  const out: string[] = [];
  let hosts: Set<number> | undefined;
  for (const name of names) {
    // A session codecast made is some session's home, never what an agent opened.
    if (isCodecastCreatedTmuxName(name)) continue;
    try {
      if (
        !tmuxEnvNamesSession(
          (
            await heartbeatHost().tmuxExec(["show-environment", "-t", name], {
              timeout: 3000,
            })
          ).stdout,
          sessionId,
        )
      )
        continue;
      // Another live agent running in one of its panes keeps the session open.
      hosts ??= await livePaneHosts(sessionId);
      const panes = (
        await heartbeatHost().tmuxExec(
          ["list-panes", "-s", "-t", name, "-F", "#{pane_pid}"],
          {
            timeout: 3000,
          },
        )
      ).stdout
        .split("\n")
        .map(Number)
        .filter(Boolean);
      if (panes.some((pid) => hosts!.has(pid))) {
        log(
          `[MIGRATE] left tmux session ${name} open: another live session runs in it`,
        );
        continue;
      }
      out.push(name);
    } catch {
      /* gone meanwhile */
    }
  }
  return out;
}

// Every ancestor of every other live agent: a pane whose pid is among them hosts that agent.
async function livePaneHosts(exceptSessionId: string): Promise<Set<number>> {
  const snapshot = await captureProcessSnapshot().catch(
    () => new Map<number, { ppid: number }>(),
  );
  const out = new Set<number>();
  for (const [id, info] of sessionProcessCache) {
    if (id === exceptSessionId) continue;
    for (
      let pid: number | undefined = info.pid, n = 0;
      pid && pid > 1 && n < 64;
      pid = snapshot.get(pid)?.ppid, n++
    )
      out.add(pid);
  }
  return out;
}

// Stop them. Rows come from one table read and every pid must still run the
// program the attribution named, so a recycled pid is never signalled.
export async function stopSessionProcessesOutsideTree(
  sessionId: string,
): Promise<ResourceProcess[]> {
  const procs = await sessionProcessesOutsideTree(sessionId).catch(
    () => [] as ResourceProcess[],
  );
  const tmuxSessions = await tmuxSessionsCreatedBy(sessionId);
  for (const name of tmuxSessions)
    await heartbeatHost()
      .tmuxExec(["kill-session", "-t", name], { timeout: 3000 })
      .catch(() => {});
  if (tmuxSessions.length)
    log(
      `[MIGRATE] closed tmux session(s) ${shortId(sessionId)} created: ${tmuxSessions.join(", ")}`,
    );
  if (procs.length === 0) return [];
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const rows = (await snapshotProcessTableAsync({ timeout: 10_000 })).filter(
    (r) => {
      const p = byPid.get(r.pid);
      return p && r.command.includes(p.name.slice(0, 15));
    },
  );
  const depth = (r: ProcRow) => {
    let d = 0;
    for (let c = byPid.get(r.ppid); c && d < 64; c = byPid.get(c.ppid)) d++;
    return d;
  };
  rows.sort((a, b) => depth(b) - depth(a));
  const { terminated, killed } = await killProcessTree(rows);
  log(
    `[MIGRATE] stopped ${terminated + killed} of ${procs.length} process(es) ${shortId(sessionId)} started outside its tree: ${procs
      .slice(0, 6)
      .map((p) => `${p.name} (${p.pid}, ${p.detached})`)
      .join(", ")}${procs.length > 6 ? ", ..." : ""}`,
  );
  return procs.filter((p) => rows.some((r) => r.pid === p.pid));
}

export async function stopLocalSessionBackends(
  conversationId: string,
  sessionId: string | undefined,
): Promise<void> {
  await (
    await heartbeatHost().ensureSessionProcess()
  ).stopLocalSessionBackends(conversationId, sessionId);
}

const CODEX_PERMISSION_PATTERNS = [
  /Would you like to run the following command\?/,
  /Press enter to confirm or esc to cancel/,
  /Do you want to proceed\?/,
];

export function startCodexPermissionPoller(
  sessionId: string,
  tmuxSession: string,
): void {
  if (codexPermissionPollers.has(sessionId)) return;
  let lastDeclinedPane: string | undefined;
  const interval = setInterval(async () => {
    if (
      codexPermissionRunning.has(sessionId) ||
      heartbeatHost().isInWakeGrace()
    )
      return;
    codexPermissionRunning.add(sessionId);
    try {
      const { stdout: paneContent } = await heartbeatHost().tmuxExec(
        ["capture-pane", "-p", "-J", "-t", tmuxSession],
        { timeout: 3000, killSignal: "SIGKILL" },
      );
      if (
        !CODEX_PERMISSION_PATTERNS.some((pattern) => pattern.test(paneContent))
      ) {
        lastDeclinedPane = undefined;
        return;
      }
      if (paneContent === lastDeclinedPane) return;
      await heartbeatHost().tmuxExec([
        "send-keys",
        "-t",
        tmuxSession,
        "Escape",
      ]);
      lastDeclinedPane = paneContent;
      log(
        `Declined unclassified Codex pane permission for session ${sessionId.slice(0, 8)}`,
      );
    } catch (err) {
      log(
        `Could not check Codex pane permissions: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      codexPermissionRunning.delete(sessionId);
    }
  }, 3000);
  codexPermissionPollers.set(sessionId, interval);
}

export function stopCodexPermissionPoller(sessionId: string): void {
  const interval = codexPermissionPollers.get(sessionId);
  if (interval) {
    clearInterval(interval);
    codexPermissionPollers.delete(sessionId);
  }
}
