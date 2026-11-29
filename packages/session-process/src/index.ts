import * as Effect from "effect/Effect";
import { makeFacade } from "@codecast/effect-kit/effect";
import { SessionProcess } from "./effect";
import { sessionProcessServiceLayer } from "./service-layer";
import type {
  HookClaimEntry,
  SessionProcessFacade,
  SessionProcessOptions,
} from "./types";

export { isProcessRunning } from "./cache";
export {
  describeProcessIdentity,
  indexHookClaims,
  isHookRegistration,
  orphanedTmuxClientPids,
  processLookupAllowsCwdFallback,
  sessionProcessGrepToken,
} from "./identity";
export type {
  CachedSessionProcess,
  CodexProcessCandidate,
  CodexSessionMetadataSummary,
  HookClaimEntry,
  HookClaimFileEntry,
  KillConversationBackendsResult,
  ManagedSessionCatalogRow,
  ProcessIdentityDeps,
  ProcessIdentityResult,
  ProcessIdentityVerdict,
  ProcessOwnershipState,
  SessionFileEntry,
  SessionOwnershipHost,
  SessionProcessFacade,
  SessionProcessHost,
  SessionProcessInfo,
  SessionProcessLogLevel,
  SessionProcessOptions,
  SessionTeardownHost,
  SessionTeardownLiveResult,
  SessionTeardownPlan,
} from "./types";

export { derivedPaneNamesFromAgentIds } from "./teardown";

export async function createSessionProcessService(
  options: SessionProcessOptions = {},
  signal?: AbortSignal,
): Promise<SessionProcessFacade> {
  const facade = makeFacade(sessionProcessServiceLayer(options));
  let service: SessionProcess["Service"];
  try {
    service = await facade.run(SessionProcess, signal);
  } catch (error) {
    await facade.dispose();
    throw error;
  }
  let disposed = false;
  const assertActive = (): void => {
    if (disposed) throw new Error("SessionProcess service disposed");
  };
  const runCall = async <A>(
    fn: () => Promise<A>,
    callerSignal?: AbortSignal,
  ) => {
    assertActive();
    return facade.run(
      Effect.tryPromise({
        try: fn,
        catch: (error) => error,
      }),
      callerSignal,
    );
  };

  return {
    registerOpportunistic: (sessionId, agentType, callerSignal) =>
      facade.run(
        service.registerOpportunistic(sessionId, agentType),
        callerSignal,
      ),
    reconcileLiveness: (platform, callerSignal) =>
      facade.run(service.reconcileLiveness(platform), callerSignal),
    validateCache: (callerSignal) =>
      facade.run(service.validateCache(), callerSignal),
    reapOrphanedTmuxClients: (callerSignal) =>
      facade.run(service.reapOrphanedTmuxClients(), callerSignal),
    forgetSession: (sessionId, callerSignal) =>
      facade.run(service.forgetSession(sessionId), callerSignal),
    findSessionProcess: (sessionId, agentType, callerSignal) =>
      runCall(
        () => service.findSessionProcess(sessionId, agentType),
        callerSignal,
      ),
    getCachedSessionProcess: (sessionId, callerSignal) =>
      runCall(() => service.getCachedSessionProcess(sessionId), callerSignal),
    cacheSessionProcess: (sessionId, info, tmuxTarget) => {
      assertActive();
      service.cacheSessionProcess(sessionId, info, tmuxTarget);
    },
    isTmuxAgentAlive: (tmuxSession, sessionId, callerSignal) =>
      runCall(
        () => service.isTmuxAgentAlive(tmuxSession, sessionId),
        callerSignal,
      ),
    tmuxAgentLiveness: (tmuxSession, sessionId, callerSignal) =>
      runCall(
        () => service.tmuxAgentLiveness(tmuxSession, sessionId),
        callerSignal,
      ),
    findAgentPidInTree: (rootPid, maxDepth, callerSignal) =>
      runCall(
        () => service.findAgentPidInTree(rootPid, maxDepth),
        callerSignal,
      ),
    isAgentProcess: (pid, callerSignal) =>
      runCall(() => service.isAgentProcess(pid), callerSignal),
    agentProcessVerdict: (pid, callerSignal) =>
      runCall(() => service.agentProcessVerdict(pid), callerSignal),
    ttyOfPid: (pid, callerSignal) =>
      runCall(() => service.ttyOfPid(pid), callerSignal),
    describeProcessIdentity: (pid, deps, callerSignal) =>
      runCall(() => service.describeProcessIdentity(pid, deps), callerSignal),
    hookClaimsForPid: ((
      pid: number,
      optsOrSignal?: { fresh: true; registryDir?: string } | AbortSignal,
      callerSignal?: AbortSignal,
    ) => {
      const opts =
        optsOrSignal && "fresh" in optsOrSignal ? optsOrSignal : undefined;
      const sig =
        optsOrSignal && !("fresh" in optsOrSignal)
          ? optsOrSignal
          : callerSignal;
      return runCall(
        (): Promise<HookClaimEntry[] | null> =>
          opts
            ? service.hookClaimsForPid(pid, opts)
            : service.hookClaimsForPid(pid),
        sig,
      );
    }) as SessionProcessFacade["hookClaimsForPid"],
    processDeclaredSession: (pid, callerSignal) =>
      runCall(() => service.processDeclaredSession(pid), callerSignal),
    rejectsForeignProcess: (
      sessionId,
      pid,
      via,
      registeredAtSec,
      callerSignal,
    ) =>
      runCall(
        () =>
          service.rejectsForeignProcess(sessionId, pid, via, registeredAtSec),
        callerSignal,
      ),
    registryRegistrationFor: (sessionId) => {
      assertActive();
      return service.registryRegistrationFor(sessionId);
    },
    dropSupersededProcessCacheEntry: (sessionId) => {
      assertActive();
      return service.dropSupersededProcessCacheEntry(sessionId);
    },
    psSnapshotLines: (args, callerSignal) =>
      runCall(() => service.psSnapshotLines(args), callerSignal),
    getDeadClaim: (sessionId) => {
      assertActive();
      return service.getDeadClaim(sessionId);
    },
    runReconcileNow: (platform, callerSignal) =>
      runCall(() => service.runReconcileNow(platform), callerSignal),
    runValidateCacheNow: (callerSignal) =>
      runCall(() => service.runValidateCacheNow(), callerSignal),
    runReapOrphanedTmuxClientsNow: (callerSignal) =>
      runCall(() => service.runReapOrphanedTmuxClientsNow(), callerSignal),
    runRegisterOpportunisticNow: (sessionId, agentType) => {
      assertActive();
      service.runRegisterOpportunisticNow(sessionId, agentType);
    },
    clearCachedSessionSync: (sessionId) => {
      assertActive();
      service.clearCachedSessionSync(sessionId);
    },
    sessionProcessOwnership: (sessionId, opts) => {
      assertActive();
      return service.sessionProcessOwnership(sessionId, opts);
    },
    acquireSessionProcessOwnership: (sessionId, callerSignal) =>
      runCall(
        () => service.acquireSessionProcessOwnership(sessionId, callerSignal),
        callerSignal,
      ),
    classifySharedPidSessions: (sessionIds) =>
      runCall(() => service.classifySharedPidSessions(sessionIds)),
    hasCodexOwnershipRollout: (sessionId) =>
      runCall(() => service.hasCodexOwnershipRollout(sessionId)),
    clearOwnershipCacheSync: () => {
      assertActive();
      service.clearOwnershipCacheSync();
    },
    derivedPaneNamesForConversation: (conversationId) => {
      assertActive();
      return service.derivedPaneNamesForConversation(conversationId);
    },
    killLocalPanesForConversation: (
      conversationId,
      sessionIdHint,
      context,
      callerSignal,
    ) => {
      assertActive();
      return facade.run(
        service.killLocalPanesForConversation(
          conversationId,
          sessionIdHint,
          context,
        ),
        callerSignal,
      );
    },
    paneFollowsFleet: (conversationId) => {
      assertActive();
      return service.paneFollowsFleet(conversationId);
    },
    killConversationBackends: (
      conversationId,
      sessionIdHint,
      retireWorkspace,
      opts,
      callerSignal,
    ) => {
      assertActive();
      return facade.run(
        service.killConversationBackends(
          conversationId,
          sessionIdHint,
          retireWorkspace,
          opts,
        ),
        callerSignal,
      );
    },
    killConversationBackendsForAgentSwitch: (
      conversationId,
      sessionIdHint,
      callerSignal,
    ) => {
      assertActive();
      return facade.run(
        service.killConversationBackendsForAgentSwitch(
          conversationId,
          sessionIdHint,
        ),
        callerSignal,
      );
    },
    stopLocalSessionBackends: (conversationId, sessionId, callerSignal) => {
      assertActive();
      return facade.run(
        service.stopLocalSessionBackends(conversationId, sessionId),
        callerSignal,
      );
    },
    dispose: () => {
      disposed = true;
      return facade.dispose();
    },
  };
}
