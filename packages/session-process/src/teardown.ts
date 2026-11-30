import type { SessionProcessOwnershipState } from "./ownership";
import type {
  KillConversationBackendsResult,
  SessionProcessHost,
  SessionProcessInfo,
  SessionTeardownHost,
} from "./types";

export type SessionTeardownDiscovery = {
  findSessionProcess: (
    sessionId: string,
    agentType?: string,
  ) => Promise<SessionProcessInfo | null>;
};

export type SessionTeardownContext = {
  host: SessionProcessHost;
  teardownHost: SessionTeardownHost;
  discovery: SessionTeardownDiscovery;
  ownership: SessionProcessOwnershipState;
};

export function derivedPaneNamesFromAgentIds(
  agentIds: readonly string[],
  conversationId: string,
): string[] {
  const convSuffix = conversationId.slice(-12);
  return agentIds.map((agent) => `cc-${agent}-${convSuffix}`);
}

async function findTmuxSessionsIfPresent(
  host: SessionProcessHost,
  sessionId: string,
): Promise<string[]> {
  if (!host.hasTmux()) return [];
  try {
    return await host.findTmuxSessionsById(sessionId);
  } catch (err) {
    if (host.isTmuxSessionMissingError(err)) return [];
    throw err;
  }
}

export async function killLocalPanesForConversation(
  ctx: SessionTeardownContext,
  conversationId: string,
  sessionIdHint: string | undefined,
  context: string,
): Promise<number> {
  const { host, teardownHost } = ctx;
  const {
    clearSessionTrackingForKill,
    buildReverseConversationCache,
    validateTmuxTarget,
    killTmuxSessionAndTree,
    getTmuxSessionOption,
    localAgentClientIds,
  } = teardownHost;

  let killed = 0;
  const stopTracking = (id: string | null | undefined) =>
    clearSessionTrackingForKill(id);

  const sessionId =
    sessionIdHint ??
    buildReverseConversationCache(host.readConversationCache())[conversationId];
  clearSessionTrackingForKill(sessionId);
  if (sessionId) {
    for (const tmuxName of await findTmuxSessionsIfPresent(host, sessionId)) {
      if (!validateTmuxTarget(tmuxName)) continue;
      stopTracking(sessionId);
      await killTmuxSessionAndTree(tmuxName);
      host.log(
        `[${context}] Killed local tmux ${tmuxName} (+process tree) for session ${sessionId.slice(0, 8)}`,
      );
      killed++;
    }
  }

  for (const derivedName of derivedPaneNamesFromAgentIds(
    localAgentClientIds,
    conversationId,
  )) {
    if (!validateTmuxTarget(derivedName)) continue;
    try {
      await host.tmuxExec(["has-session", "-t", derivedName], {
        timeout: 3000,
      });
    } catch {
      continue;
    }
    const derivedSessionId =
      (
        await getTmuxSessionOption(derivedName, "@codecast_session_id")
      )?.trim() || null;
    stopTracking(derivedSessionId);
    await killTmuxSessionAndTree(derivedName);
    host.log(
      `[${context}] Killed tmux ${derivedName} by derived name (session ${derivedSessionId?.slice(0, 8) ?? "?"}) for conversation ${conversationId.slice(0, 12)}`,
    );
    killed++;
  }
  return killed;
}

export function paneFollowsFleet(
  ctx: SessionTeardownContext,
  conversationId: string,
): boolean | null {
  const { host, teardownHost } = ctx;
  const sessionId = teardownHost.buildReverseConversationCache(
    host.readConversationCache(),
  )[conversationId];
  const names = new Set(
    [
      teardownHost.startedSessionTmuxFor(conversationId)?.tmuxSession,
      sessionId ? teardownHost.resumeSessionCache.get(sessionId) : undefined,
    ].filter((name): name is string => Boolean(name)),
  );
  const verdict = teardownHost.paneFollowsFleetAccount(names);
  return verdict.matched ? verdict.followsFleet : null;
}

export async function killConversationBackends(
  ctx: SessionTeardownContext,
  conversationId: string,
  sessionIdHint?: string,
  retireWorkspace = false,
  opts: { keepTurnClaims?: boolean } = {},
): Promise<KillConversationBackendsResult> {
  const { host, teardownHost, discovery, ownership } = ctx;
  const {
    startedSessionTmuxFor,
    persistedAppServerCwdFor,
    claudeSdkCwdFor,
    ownedCwdFor,
    teardownConversationBackendsLive,
    forgetProcessExecutionConversation,
    markSessionCompletedAndStopStatus,
    sendStoppedAgentStatus,
    buildReverseConversationCache,
    planSessionTeardown,
    detectSessionAgentType,
    tmuxPaneCwd,
    validateTmuxTarget,
    killTmuxSessionAndTree,
    reapPidTree,
    resumeSessionCache,
    clearSessionRuntimeTracking,
    reapOrphanEngines,
    isPidAlive,
    clearConversationDeliveryAndResumeState,
    releaseSessionMadeWorktrees,
    releaseSessionWorktree,
    forgetClaudeSdkSession,
  } = teardownHost;
  const { findSessionProcess } = discovery;

  let result: string | undefined;
  let error: string | undefined;

  const ownedCwd = ownedCwdFor?.(conversationId);
  let gcCwd: string | undefined =
    startedSessionTmuxFor(conversationId)?.projectPath ??
    persistedAppServerCwdFor(conversationId) ??
    claudeSdkCwdFor(conversationId) ??
    ownedCwd;

  const teardown = await teardownConversationBackendsLive(conversationId, {
    interruptActiveTurn: true,
    keepSdkBinding: true,
    keepCodexResume: true,
    keepTurnClaims: opts.keepTurnClaims,
  });
  await forgetProcessExecutionConversation(conversationId);
  if (teardown.killedAppServer && teardown.appServerThreadId) {
    markSessionCompletedAndStopStatus(
      conversationId,
      teardown.appServerThreadId,
    );
    host.log(
      `[REMOTE] Killed app-server thread ${teardown.appServerThreadId.slice(0, 8)} for conversation ${conversationId.slice(0, 12)}`,
    );
    result = "killed_app_server";
  }
  if (teardown.killedTmux) {
    result = "killed_tmux";
  }
  if (teardown.killedSdk) {
    sendStoppedAgentStatus(conversationId, teardown.killedSdk);
    result = "killed_sdk";
  }

  const cache = host.readConversationCache();
  const reverse = buildReverseConversationCache(cache);
  const sessionId = reverse[conversationId] ?? sessionIdHint;
  const teardownPlan = planSessionTeardown(
    sessionId
      ? await ownership.acquireSessionProcessOwnership(sessionId)
      : "unknown",
  );
  let sessionPid: number | undefined;
  if (sessionId && !result && !teardownPlan.reapPidTree) {
    host.log(
      `[REMOTE] Skipping process teardown for ${host.shortId(sessionId)}: does not own its process (conversation ${conversationId.slice(0, 12)})`,
    );
  } else if (sessionId && !result) {
    const proc = await findSessionProcess(
      sessionId,
      detectSessionAgentType(sessionId),
    );
    if (proc) {
      sessionPid = proc.pid;
      const tmuxTarget = await host.findTmuxPaneForTty(proc.tty);
      if (tmuxTarget && validateTmuxTarget(tmuxTarget)) {
        const tmuxSessionName = tmuxTarget.split(":")[0]!;
        gcCwd ??= await tmuxPaneCwd(tmuxTarget);
        await killTmuxSessionAndTree(tmuxSessionName);
        await reapPidTree(proc.pid);
        result = "killed_tmux";
        host.log(
          `[REMOTE] Killed tmux ${tmuxSessionName} + process tree for conversation ${conversationId.slice(0, 12)}`,
        );
      } else {
        const n = await reapPidTree(proc.pid);
        if (n > 0) {
          result = "killed_sigkill";
          host.log(
            `[REMOTE] SIGKILLed pid ${proc.pid} + descendants (${n} procs) for conversation ${conversationId.slice(0, 12)}`,
          );
        } else {
          error = `Failed to kill pid ${proc.pid}`;
        }
      }
    }
  }

  if (sessionId) {
    const cachedTmux = resumeSessionCache.get(sessionId);
    if (
      cachedTmux &&
      validateTmuxTarget(cachedTmux) &&
      !teardownPlan.killCachedResumeTmux
    ) {
      resumeSessionCache.delete(sessionId);
      host.log(
        `[REMOTE] Dropped cached resume tmux ${cachedTmux} for ${host.shortId(sessionId)} without killing it (session does not own that pane)`,
      );
    } else if (cachedTmux && validateTmuxTarget(cachedTmux)) {
      await killTmuxSessionAndTree(cachedTmux);
      host.log(
        `[REMOTE] Killed cached resume tmux ${cachedTmux} (+process tree) for session ${host.shortId(sessionId)}`,
      );
      resumeSessionCache.delete(sessionId);
      if (!result) result = "killed_tmux";
    }
    clearSessionRuntimeTracking(sessionId);
    void reapOrphanEngines(sessionId);
  }

  if (
    (await killLocalPanesForConversation(
      ctx,
      conversationId,
      sessionId,
      "REMOTE",
    )) > 0 &&
    !result
  ) {
    result = "killed_tmux";
  }

  if (sessionPid && isPidAlive(sessionPid)) {
    await reapPidTree(sessionPid);
    if (isPidAlive(sessionPid)) {
      error = `pid ${sessionPid} of session ${host.shortId(sessionId!)} survived the kill`;
    }
  }

  await clearConversationDeliveryAndResumeState(
    conversationId,
    sessionId,
    "REMOTE",
  );

  if (
    retireWorkspace &&
    gcCwd &&
    (teardown.killedAppServer ||
      teardown.killedSdk ||
      Boolean(ownedCwd) ||
      teardownPlan.reapPidTree) &&
    !error
  ) {
    if (sessionId) {
      await releaseSessionMadeWorktrees(sessionId, gcCwd).catch((err) =>
        host.log(
          `[WORKTREE-GC] made-worktree release failed: ${String(err).slice(0, 120)}`,
        ),
      );
    }
    const verdict = await releaseSessionWorktree(gcCwd, conversationId);
    host.log(
      `[WORKTREE-GC] ${verdict.action}${"reason" in verdict && verdict.reason ? `: ${verdict.reason}` : ""}`,
    );
    if (verdict.action === "released" && teardown.killedSdk) {
      await forgetClaudeSdkSession(conversationId);
    }
  }

  if (!result) result = sessionId ? "no_process" : "no_session";
  return { result, error };
}

export async function killConversationBackendsForAgentSwitch(
  ctx: SessionTeardownContext,
  conversationId: string,
  sessionIdHint?: string,
): Promise<KillConversationBackendsResult> {
  const { host, teardownHost, ownership } = ctx;
  const {
    buildReverseConversationCache,
    startedSessionTmuxFor,
    teardownConversationBackendsLive,
    planSessionTeardown,
    resumeSessionCache,
    validateTmuxTarget,
    killTmuxSessionAndTree,
    clearSessionTrackingForKill,
    clearConversationDeliveryAndResumeState,
  } = teardownHost;

  const cache = host.readConversationCache();
  const sessionId =
    buildReverseConversationCache(cache)[conversationId] ?? sessionIdHint;
  const startedTmux = startedSessionTmuxFor(conversationId)?.tmuxSession;
  const teardown = await teardownConversationBackendsLive(conversationId, {
    interruptActiveTurn: true,
  });
  let result = teardown.killedAppServer
    ? "killed_app_server"
    : teardown.killedTmux
      ? "killed_tmux"
      : undefined;

  if (sessionId) {
    const plan = planSessionTeardown(
      await ownership.acquireSessionProcessOwnership(sessionId),
    );
    const cachedTmux = resumeSessionCache.get(sessionId);
    if (
      cachedTmux &&
      cachedTmux !== startedTmux &&
      validateTmuxTarget(cachedTmux) &&
      plan.killCachedResumeTmux
    ) {
      await killTmuxSessionAndTree(cachedTmux);
      result = "killed_tmux";
      host.log(
        `[AGENT-SWITCH] Killed cached tmux ${cachedTmux} for ${host.shortId(sessionId)}`,
      );
    } else if (!result && (!cachedTmux || !plan.killCachedResumeTmux)) {
      return killConversationBackends(ctx, conversationId, sessionIdHint);
    }
    clearSessionTrackingForKill(sessionId);
  } else if (!result) {
    return killConversationBackends(ctx, conversationId, sessionIdHint);
  }

  await clearConversationDeliveryAndResumeState(
    conversationId,
    sessionId,
    "AGENT-SWITCH",
  );
  return { result: result ?? "no_process" };
}

export async function stopLocalSessionBackends(
  ctx: SessionTeardownContext,
  conversationId: string,
  sessionId: string | undefined,
): Promise<void> {
  const { host, teardownHost, discovery, ownership } = ctx;
  const {
    teardownConversationBackendsLive,
    planSessionTeardown,
    detectSessionAgentType,
    validateTmuxTarget,
    killTmuxSessionAndTree,
    reapPidTree,
    resumeSessionCache,
    clearSessionRuntimeTracking,
  } = teardownHost;
  const { findSessionProcess } = discovery;

  let failure: unknown;
  const noteFailure = (err: unknown): void => {
    if (failure === undefined) failure = err;
  };

  await teardownConversationBackendsLive(conversationId, {
    interruptActiveTurn: true,
  }).catch(noteFailure);
  if (!sessionId) {
    if (failure !== undefined) throw failure;
    return;
  }

  const teardownPlan = planSessionTeardown(
    await ownership.acquireSessionProcessOwnership(sessionId),
  );
  try {
    if (teardownPlan.reapPidTree) {
      const proc = await findSessionProcess(
        sessionId,
        detectSessionAgentType(sessionId),
      );
      if (proc) {
        const tmuxTarget = await host.findTmuxPaneForTty(proc.tty);
        if (tmuxTarget && validateTmuxTarget(tmuxTarget)) {
          await killTmuxSessionAndTree(tmuxTarget.split(":")[0]!).catch(
            noteFailure,
          );
        }
        await reapPidTree(proc.pid).catch(() => 0);
      }
    }
  } catch (err) {
    noteFailure(err);
  }

  const cachedTmux = resumeSessionCache.get(sessionId);
  if (cachedTmux && validateTmuxTarget(cachedTmux)) {
    if (teardownPlan.killCachedResumeTmux) {
      await killTmuxSessionAndTree(cachedTmux).catch(noteFailure);
    } else {
      host.log(
        `Dropped cached resume tmux ${cachedTmux} for ${host.shortId(sessionId)} without killing it (session does not own that pane)`,
      );
    }
    resumeSessionCache.delete(sessionId);
  }

  clearSessionRuntimeTracking(sessionId);
  let tmuxNames: string[] = [];
  try {
    tmuxNames = await findTmuxSessionsIfPresent(host, sessionId);
  } catch (err) {
    noteFailure(err);
  }
  for (const tmuxName of tmuxNames) {
    if (!validateTmuxTarget(tmuxName)) continue;
    await killTmuxSessionAndTree(tmuxName).catch(noteFailure);
  }
  if (failure !== undefined) throw failure;
}

export function makeSessionProcessTeardown(
  host: SessionProcessHost,
  discovery: SessionTeardownDiscovery,
  ownership: SessionProcessOwnershipState,
) {
  const requireTeardownHost = (): SessionTeardownContext => {
    if (!host.teardown) {
      throw new Error("SessionProcess teardown host unavailable");
    }
    return {
      host,
      teardownHost: host.teardown,
      discovery,
      ownership,
    };
  };

  return {
    derivedPaneNamesForConversation(conversationId: string): string[] {
      const { teardownHost } = requireTeardownHost();
      return derivedPaneNamesFromAgentIds(
        teardownHost.localAgentClientIds,
        conversationId,
      );
    },
    killLocalPanesForConversation(
      conversationId: string,
      sessionIdHint: string | undefined,
      context: string,
    ): Promise<number> {
      return killLocalPanesForConversation(
        requireTeardownHost(),
        conversationId,
        sessionIdHint,
        context,
      );
    },
    paneFollowsFleet(conversationId: string): boolean | null {
      return paneFollowsFleet(requireTeardownHost(), conversationId);
    },
    killConversationBackends(
      conversationId: string,
      sessionIdHint?: string,
      retireWorkspace = false,
      opts: { keepTurnClaims?: boolean } = {},
    ): Promise<KillConversationBackendsResult> {
      return killConversationBackends(
        requireTeardownHost(),
        conversationId,
        sessionIdHint,
        retireWorkspace,
        opts,
      );
    },
    killConversationBackendsForAgentSwitch(
      conversationId: string,
      sessionIdHint?: string,
    ): Promise<KillConversationBackendsResult> {
      return killConversationBackendsForAgentSwitch(
        requireTeardownHost(),
        conversationId,
        sessionIdHint,
      );
    },
    stopLocalSessionBackends(
      conversationId: string,
      sessionId: string | undefined,
    ): Promise<void> {
      return stopLocalSessionBackends(
        requireTeardownHost(),
        conversationId,
        sessionId,
      );
    },
  };
}

export type SessionProcessTeardownState = ReturnType<
  typeof makeSessionProcessTeardown
>;
