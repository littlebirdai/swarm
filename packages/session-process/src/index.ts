import { makeFacade } from "@codecast/effect-kit/effect";
import { SessionProcess } from "./effect";
import { sessionProcessServiceLayer } from "./service-layer";
import type { SessionProcessFacade, SessionProcessOptions } from "./types";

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
  HookClaimEntry,
  HookClaimFileEntry,
  ManagedSessionCatalogRow,
  ProcessIdentityDeps,
  ProcessIdentityResult,
  ProcessIdentityVerdict,
  SessionProcessFacade,
  SessionProcessHost,
  SessionProcessInfo,
  SessionProcessLogLevel,
  SessionProcessOptions,
} from "./types";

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
    findSessionProcess: (sessionId, agentType) =>
      service.findSessionProcess(sessionId, agentType),
    getCachedSessionProcess: (sessionId) =>
      service.getCachedSessionProcess(sessionId),
    cacheSessionProcess: (sessionId, info, tmuxTarget) =>
      service.cacheSessionProcess(sessionId, info, tmuxTarget),
    isTmuxAgentAlive: (tmuxSession, sessionId) =>
      service.isTmuxAgentAlive(tmuxSession, sessionId),
    tmuxAgentLiveness: (tmuxSession, sessionId) =>
      service.tmuxAgentLiveness(tmuxSession, sessionId),
    findAgentPidInTree: (rootPid, maxDepth) =>
      service.findAgentPidInTree(rootPid, maxDepth),
    isAgentProcess: (pid) => service.isAgentProcess(pid),
    agentProcessVerdict: (pid) => service.agentProcessVerdict(pid),
    ttyOfPid: (pid) => service.ttyOfPid(pid),
    describeProcessIdentity: (pid, deps) =>
      service.describeProcessIdentity(pid, deps),
    hookClaimsForPid: ((
      pid: number,
      opts?: { fresh: true; registryDir?: string },
    ) =>
      opts
        ? service.hookClaimsForPid(pid, opts)
        : service.hookClaimsForPid(
            pid,
          )) as SessionProcessFacade["hookClaimsForPid"],
    processDeclaredSession: (pid) => service.processDeclaredSession(pid),
    rejectsForeignProcess: (sessionId, pid, via, registeredAtSec) =>
      service.rejectsForeignProcess(sessionId, pid, via, registeredAtSec),
    registryRegistrationFor: (sessionId) =>
      service.registryRegistrationFor(sessionId),
    dropSupersededProcessCacheEntry: (sessionId) =>
      service.dropSupersededProcessCacheEntry(sessionId),
    psSnapshotLines: (args) => service.psSnapshotLines(args),
    getDeadClaim: (sessionId) => service.getDeadClaim(sessionId),
    runReconcileNow: (platform) => service.runReconcileNow(platform),
    runValidateCacheNow: () => service.runValidateCacheNow(),
    runReapOrphanedTmuxClientsNow: () =>
      service.runReapOrphanedTmuxClientsNow(),
    runRegisterOpportunisticNow: (sessionId, agentType) =>
      service.runRegisterOpportunisticNow(sessionId, agentType),
    clearCachedSessionSync: (sessionId) =>
      service.clearCachedSessionSync(sessionId),
    dispose: () => facade.dispose(),
  };
}
