import {
  makeHandlerPool,
  SupervisorBus,
  type BusMessage,
} from "@codecast/edge-supervisor/effect";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import { makeSessionProcessCache } from "./cache";
import { makeSessionProcessDiscovery } from "./discovery";
import { makeSessionProcessLiveness } from "./liveness";
import type {
  HookClaimEntry,
  ProcessIdentityDeps,
  ProcessIdentityResult,
  SessionProcessHost,
  SessionProcessInfo,
  SessionProcessOptions,
} from "./types";

export class SessionProcess extends Context.Service<
  SessionProcess,
  {
    registerOpportunistic(
      sessionId: string,
      agentType: string,
    ): Effect.Effect<void>;
    reconcileLiveness(platform?: string): Effect.Effect<void>;
    validateCache(): Effect.Effect<void>;
    reapOrphanedTmuxClients(): Effect.Effect<void>;
    forgetSession(sessionId: string): Effect.Effect<void>;
    findSessionProcess(
      sessionId: string,
      agentType?: string,
    ): Promise<SessionProcessInfo | null>;
    getCachedSessionProcess(
      sessionId: string,
    ): Promise<SessionProcessInfo | null>;
    cacheSessionProcess(
      sessionId: string,
      info: SessionProcessInfo,
      tmuxTarget?: string,
    ): void;
    isTmuxAgentAlive(tmuxSession: string, sessionId?: string): Promise<boolean>;
    tmuxAgentLiveness(
      tmuxSession: string,
      sessionId?: string,
    ): Promise<boolean | null>;
    findAgentPidInTree(
      rootPid: number,
      maxDepth?: number,
    ): Promise<number | null>;
    isAgentProcess(pid: number): Promise<boolean>;
    agentProcessVerdict(pid: number): Promise<boolean | null>;
    ttyOfPid(pid: number): Promise<string>;
    describeProcessIdentity(
      pid: number,
      deps?: ProcessIdentityDeps,
    ): Promise<ProcessIdentityResult>;
    hookClaimsForPid(pid: number): Promise<HookClaimEntry[]>;
    hookClaimsForPid(
      pid: number,
      opts: { fresh: true; registryDir?: string },
    ): Promise<HookClaimEntry[] | null>;
    processDeclaredSession(pid: number): Promise<string | null>;
    rejectsForeignProcess(
      sessionId: string,
      pid: number,
      via: string,
      registeredAtSec?: number,
    ): Promise<boolean>;
    registryRegistrationFor(sessionId: string): unknown;
    dropSupersededProcessCacheEntry(sessionId: string): boolean;
    psSnapshotLines(args: string[]): Promise<string[]>;
    getDeadClaim(sessionId: string): unknown;
    runReconcileNow(platform?: string): Promise<void>;
    runValidateCacheNow(): Promise<void>;
    runReapOrphanedTmuxClientsNow(): Promise<void>;
    runRegisterOpportunisticNow(sessionId: string, agentType: string): void;
    clearCachedSessionSync(sessionId: string): void;
  }
>()("@codecast/session-process/SessionProcess") {
  static layer(options: SessionProcessOptions = {}) {
    return Layer.effect(
      SessionProcess,
      Effect.gen(function* () {
        const bus = yield* SupervisorBus;
        const subscription = yield* bus.subscribe();
        const host = options.host;
        const cache = host ? makeSessionProcessCache(host) : undefined;
        const discovery =
          host && cache ? makeSessionProcessDiscovery(host, cache) : undefined;
        const liveness =
          host && cache ? makeSessionProcessLiveness(host, cache) : undefined;
        const pool = makeHandlerPool(options.limits);

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            discovery?.clear();
            cache?.clear();
          }),
        );

        const requireReady = (): {
          host: SessionProcessHost;
          cache: NonNullable<typeof cache>;
          discovery: NonNullable<typeof discovery>;
          liveness: NonNullable<typeof liveness>;
        } => {
          if (!host || !cache || !discovery || !liveness)
            throw new Error("SessionProcess host unavailable");
          return { host, cache, discovery, liveness };
        };

        const registerOpportunistic = Effect.fn(
          "SessionProcess.registerOpportunistic",
        )(function* (sessionId: string, agentType: string) {
          yield* bus
            .publish({
              kind: "session.process.register",
              session_id: sessionId,
              agent_type: agentType,
            })
            .pipe(Effect.catch(() => Effect.void));
        });

        const reconcileLiveness = Effect.fn("SessionProcess.reconcileLiveness")(
          function* (platform?: string) {
            yield* bus
              .publish({
                kind: "session.process.reconcile",
                ...(platform ? { platform } : {}),
              })
              .pipe(Effect.catch(() => Effect.void));
          },
        );

        const validateCache = Effect.fn("SessionProcess.validateCache")(
          function* () {
            yield* bus
              .publish({ kind: "session.process.validate" })
              .pipe(Effect.catch(() => Effect.void));
          },
        );

        const reapOrphanedTmuxClients = Effect.fn(
          "SessionProcess.reapOrphanedTmuxClients",
        )(function* () {
          yield* bus
            .publish({ kind: "session.process.reap_orphans" })
            .pipe(Effect.catch(() => Effect.void));
        });

        const forgetSession = Effect.fn("SessionProcess.forgetSession")(
          function* (sessionId: string) {
            cache?.forgetSession(sessionId);
            yield* bus
              .publish({
                kind: "session.process.forget",
                session_id: sessionId,
              })
              .pipe(Effect.catch(() => Effect.void));
          },
        );

        const runGuarded = (label: string, fn: () => Promise<void>) =>
          Effect.tryPromise({
            try: fn,
            catch: (error) => error,
          }).pipe(
            Effect.catch((error) =>
              Effect.sync(() =>
                host?.log(
                  `${label}: ${error instanceof Error ? error.message : String(error)}`,
                  "warn",
                ),
              ),
            ),
          );

        const dispatchBusCommand = (
          message: BusMessage,
        ): Effect.Effect<void> => {
          switch (message.kind) {
            case "session.process.register":
              return Effect.sync(() => {
                discovery?.tryRegisterSessionProcess(
                  message.session_id,
                  message.agent_type,
                );
              });
            case "session.process.forget":
              return Effect.sync(() => {
                cache?.forgetSession(message.session_id);
              });
            case "session.process.reconcile":
              return pool.dispatch(
                runGuarded("Session process liveness reconcile failed", () =>
                  liveness
                    ? liveness.reconcileSessionLiveness(message.platform)
                    : Promise.resolve(),
                ),
                Effect.void,
              );
            case "session.process.validate":
              return pool.dispatch(
                runGuarded("Session process cache validation failed", () =>
                  cache ? cache.validateProcessCache() : Promise.resolve(),
                ),
                Effect.void,
              );
            case "session.process.reap_orphans":
              return pool.dispatch(
                runGuarded("Orphaned tmux client reap failed", () =>
                  discovery
                    ? discovery.reapOrphanedTmuxClients()
                    : Promise.resolve(),
                ),
                Effect.void,
              );
            default:
              return Effect.void;
          }
        };

        yield* Effect.forkScoped(
          Effect.forever(
            Effect.gen(function* () {
              const message = yield* PubSub.take(subscription);
              yield* dispatchBusCommand(message);
            }),
            { disableYield: true },
          ),
          { startImmediately: true },
        );

        return SessionProcess.of({
          registerOpportunistic,
          reconcileLiveness,
          validateCache,
          reapOrphanedTmuxClients,
          forgetSession,
          findSessionProcess: (sessionId, agentType) =>
            requireReady().discovery.findSessionProcess(sessionId, agentType),
          getCachedSessionProcess: (sessionId) =>
            requireReady().cache.getCachedSessionProcess(sessionId),
          cacheSessionProcess: (sessionId, info, tmuxTarget) =>
            requireReady().cache.cacheSessionProcess(
              sessionId,
              info,
              tmuxTarget,
            ),
          isTmuxAgentAlive: (tmuxSession, sessionId) =>
            requireReady().liveness.isTmuxAgentAlive(tmuxSession, sessionId),
          tmuxAgentLiveness: (tmuxSession, sessionId) =>
            requireReady().liveness.tmuxAgentLiveness(tmuxSession, sessionId),
          findAgentPidInTree: (rootPid, maxDepth) =>
            requireReady().liveness.findAgentPidInTree(rootPid, maxDepth),
          isAgentProcess: (pid) => requireReady().cache.isAgentProcess(pid),
          agentProcessVerdict: (pid) =>
            requireReady().cache.agentProcessVerdict(pid),
          ttyOfPid: (pid) => requireReady().cache.ttyOfPid(pid),
          describeProcessIdentity: (pid, deps) =>
            requireReady().cache.describeProcessIdentity(pid, deps),
          hookClaimsForPid: ((
            pid: number,
            opts?: { fresh: true; registryDir?: string },
          ) =>
            opts
              ? requireReady().cache.hookClaimsForPid(pid, opts)
              : requireReady().cache.hookClaimsForPid(
                  pid,
                )) as SessionProcess["Service"]["hookClaimsForPid"],
          processDeclaredSession: (pid) =>
            requireReady().cache.processDeclaredSession(pid),
          rejectsForeignProcess: (sessionId, pid, via, registeredAtSec) =>
            requireReady().cache.rejectsForeignProcess(
              sessionId,
              pid,
              via,
              registeredAtSec,
            ),
          registryRegistrationFor: (sessionId) =>
            requireReady().cache.registryRegistrationFor(sessionId),
          dropSupersededProcessCacheEntry: (sessionId) =>
            requireReady().cache.dropSupersededProcessCacheEntry(sessionId),
          psSnapshotLines: (args) =>
            requireReady().discovery.psSnapshotLines(args),
          getDeadClaim: (sessionId) =>
            requireReady().cache.getDeadClaim(sessionId),
          runReconcileNow: (platform) =>
            requireReady().liveness.reconcileSessionLiveness(platform),
          runValidateCacheNow: () =>
            requireReady().cache.validateProcessCache(),
          runReapOrphanedTmuxClientsNow: () =>
            requireReady().discovery.reapOrphanedTmuxClients(),
          runRegisterOpportunisticNow: (sessionId, agentType) =>
            requireReady().discovery.tryRegisterSessionProcess(
              sessionId,
              agentType,
            ),
          clearCachedSessionSync: (sessionId) =>
            requireReady().cache.forgetSession(sessionId),
        });
      }),
    );
  }
}

export { SupervisorBus } from "@codecast/edge-supervisor/effect";
