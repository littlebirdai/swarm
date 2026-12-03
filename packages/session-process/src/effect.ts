import { randomUUID } from "node:crypto";
import {
  makeHandlerPool,
  SupervisorBus,
  type BusMessage,
  type BusRequestError,
} from "@codecast/edge-supervisor/effect";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import { makeSessionProcessCache } from "./cache";
import { makeSessionProcessDiscovery } from "./discovery";
import { makeSessionProcessLiveness } from "./liveness";
import { makeSessionProcessOwnership } from "./ownership";
import { makeSessionProcessTeardown } from "./teardown";
import type {
  HookClaimEntry,
  KillConversationBackendsResult,
  ProcessIdentityDeps,
  ProcessIdentityResult,
  ProcessOwnershipState,
  SessionProcessHost,
  SessionProcessInfo,
  SessionProcessOptions,
} from "./types";

const TEARDOWN_BUS_TIMEOUT_MS = 90_000;

export class SessionTeardownError extends Data.TaggedError(
  "SessionTeardownError",
)<{
  readonly message: string;
}> {}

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
    killLocalPanesForConversation(
      conversationId: string,
      sessionIdHint: string | undefined,
      context: string,
    ): Effect.Effect<number, SessionTeardownError | BusRequestError>;
    killConversationBackends(
      conversationId: string,
      sessionIdHint?: string,
      retireWorkspace?: boolean,
      opts?: { keepTurnClaims?: boolean },
    ): Effect.Effect<KillConversationBackendsResult>;
    killConversationBackendsForAgentSwitch(
      conversationId: string,
      sessionIdHint?: string,
    ): Effect.Effect<KillConversationBackendsResult>;
    stopLocalSessionBackends(
      conversationId: string,
      sessionId: string | undefined,
    ): Effect.Effect<void, SessionTeardownError | BusRequestError>;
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
    sessionProcessOwnership(
      sessionId: string,
      opts?: { staleOk?: boolean },
    ): ProcessOwnershipState;
    acquireSessionProcessOwnership(
      sessionId: string,
      signal?: AbortSignal,
    ): Promise<ProcessOwnershipState>;
    classifySharedPidSessions(
      sessionIds: string[],
      signal?: AbortSignal,
    ): Promise<Set<string>>;
    hasCodexOwnershipRollout(
      sessionId: string,
      signal?: AbortSignal,
    ): Promise<boolean>;
    clearOwnershipCacheSync(): void;
    derivedPaneNamesForConversation(conversationId: string): string[];
    paneFollowsFleet(conversationId: string): boolean | null;
  }
>()("@codecast/session-process/SessionProcess") {
  static layer(options: SessionProcessOptions = {}) {
    return Layer.effect(
      SessionProcess,
      Effect.gen(function* () {
        const bus = yield* SupervisorBus;
        const subscription = yield* bus.subscribe([
          "session.process.register",
          "session.process.reconcile",
          "session.process.validate",
          "session.process.reap_orphans",
          "session.process.forget",
          "session.process.teardown",
          "session.process.stop_local",
          "session.process.kill_panes",
        ]);
        const host = options.host;
        const cache = host ? makeSessionProcessCache(host) : undefined;
        const discovery =
          host && cache ? makeSessionProcessDiscovery(host, cache) : undefined;
        const liveness =
          host && cache ? makeSessionProcessLiveness(host, cache) : undefined;
        const ownership = host ? makeSessionProcessOwnership(host) : undefined;
        const teardown =
          host && discovery && ownership
            ? makeSessionProcessTeardown(host, discovery, ownership)
            : undefined;
        const pool = makeHandlerPool(options.limits);

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            ownership?.clear();
            discovery?.clear();
            cache?.clear();
          }),
        );

        const requireReady = (): {
          host: SessionProcessHost;
          cache: NonNullable<typeof cache>;
          discovery: NonNullable<typeof discovery>;
          liveness: NonNullable<typeof liveness>;
          ownership: NonNullable<typeof ownership>;
          teardown: NonNullable<typeof teardown>;
        } => {
          if (
            !host ||
            !cache ||
            !discovery ||
            !liveness ||
            !ownership ||
            !teardown
          ) {
            throw new Error("SessionProcess host unavailable");
          }
          return { host, cache, discovery, liveness, ownership, teardown };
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

        const killLocalPanesForConversation = Effect.fn(
          "SessionProcess.killLocalPanesForConversation",
        )(function* (
          conversationId: string,
          sessionIdHint: string | undefined,
          context: string,
        ) {
          const requestId = randomUUID();
          return yield* bus
            .request(
              {
                kind: "session.process.kill_panes",
                request_id: requestId,
                conversation_id: conversationId,
                ...(sessionIdHint !== undefined
                  ? { session_id_hint: sessionIdHint }
                  : {}),
                context,
              },
              "session.process.kill_panes.result",
              (response) => response.request_id === requestId,
              TEARDOWN_BUS_TIMEOUT_MS,
            )
            .pipe(
              Effect.flatMap((response) =>
                response.error !== undefined
                  ? Effect.fail(
                      new SessionTeardownError({ message: response.error }),
                    )
                  : Effect.succeed(response.killed),
              ),
              Effect.catch((error) => {
                host?.log(
                  `Session pane sweep failed: ${error instanceof Error ? error.message : String(error)}`,
                  "warn",
                );
                return Effect.fail(error);
              }),
            );
        });

        const killConversationBackends = Effect.fn(
          "SessionProcess.killConversationBackends",
        )(function* (
          conversationId: string,
          sessionIdHint?: string,
          retireWorkspace = false,
          opts: { keepTurnClaims?: boolean } = {},
        ) {
          const requestId = randomUUID();
          return yield* bus
            .request(
              {
                kind: "session.process.teardown",
                request_id: requestId,
                conversation_id: conversationId,
                ...(sessionIdHint !== undefined
                  ? { session_id_hint: sessionIdHint }
                  : {}),
                ...(retireWorkspace ? { retire_workspace: true } : {}),
                ...(opts.keepTurnClaims ? { keep_turn_claims: true } : {}),
              },
              "session.process.teardown.result",
              (response) => response.request_id === requestId,
              TEARDOWN_BUS_TIMEOUT_MS,
            )
            .pipe(
              Effect.map((response): KillConversationBackendsResult => ({
                ...(response.result !== undefined
                  ? { result: response.result }
                  : {}),
                ...(response.error !== undefined
                  ? { error: response.error }
                  : {}),
              })),
              Effect.catch((error) =>
                Effect.succeed<KillConversationBackendsResult>({
                  error: error instanceof Error ? error.message : String(error),
                }),
              ),
            );
        });

        const killConversationBackendsForAgentSwitch = Effect.fn(
          "SessionProcess.killConversationBackendsForAgentSwitch",
        )(function* (conversationId: string, sessionIdHint?: string) {
          const requestId = randomUUID();
          return yield* bus
            .request(
              {
                kind: "session.process.teardown",
                request_id: requestId,
                conversation_id: conversationId,
                ...(sessionIdHint !== undefined
                  ? { session_id_hint: sessionIdHint }
                  : {}),
                agent_switch: true,
              },
              "session.process.teardown.result",
              (response) => response.request_id === requestId,
              TEARDOWN_BUS_TIMEOUT_MS,
            )
            .pipe(
              Effect.map((response): KillConversationBackendsResult => ({
                ...(response.result !== undefined
                  ? { result: response.result }
                  : {}),
                ...(response.error !== undefined
                  ? { error: response.error }
                  : {}),
              })),
              Effect.catch((error) =>
                Effect.succeed<KillConversationBackendsResult>({
                  error: error instanceof Error ? error.message : String(error),
                }),
              ),
            );
        });

        const stopLocalSessionBackends = Effect.fn(
          "SessionProcess.stopLocalSessionBackends",
        )(function* (conversationId: string, sessionId: string | undefined) {
          const requestId = randomUUID();
          yield* bus
            .request(
              {
                kind: "session.process.stop_local",
                request_id: requestId,
                conversation_id: conversationId,
                ...(sessionId !== undefined ? { session_id: sessionId } : {}),
              },
              "session.process.stop_local.result",
              (response) => response.request_id === requestId,
              TEARDOWN_BUS_TIMEOUT_MS,
            )
            .pipe(
              Effect.flatMap((response) =>
                response.error !== undefined
                  ? Effect.fail(
                      new SessionTeardownError({ message: response.error }),
                    )
                  : Effect.void,
              ),
              Effect.catch((error) => {
                host?.log(
                  `Session local backend stop failed: ${error instanceof Error ? error.message : String(error)}`,
                  "warn",
                );
                return Effect.fail(error);
              }),
            );
        });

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
            case "session.process.teardown": {
              const publishResult = (payload: KillConversationBackendsResult) =>
                bus
                  .publish({
                    kind: "session.process.teardown.result",
                    request_id: message.request_id,
                    ...(payload.result !== undefined
                      ? { result: payload.result }
                      : {}),
                    ...(payload.error !== undefined
                      ? { error: payload.error }
                      : {}),
                  })
                  .pipe(Effect.catch(() => Effect.void));
              const runTeardown = Effect.gen(function* () {
                const outcome = yield* Effect.tryPromise({
                  try: () => {
                    if (!teardown) {
                      return Promise.resolve<KillConversationBackendsResult>({
                        error: "SessionProcess host unavailable",
                      });
                    }
                    return message.agent_switch
                      ? teardown.killConversationBackendsForAgentSwitch(
                          message.conversation_id,
                          message.session_id_hint,
                        )
                      : teardown.killConversationBackends(
                          message.conversation_id,
                          message.session_id_hint,
                          message.retire_workspace ?? false,
                          { keepTurnClaims: message.keep_turn_claims },
                        );
                  },
                  catch: (error): KillConversationBackendsResult => ({
                    error:
                      error instanceof Error ? error.message : String(error),
                  }),
                }).pipe(Effect.catch((err) => Effect.succeed(err)));
                yield* publishResult(outcome);
              });
              return pool.dispatch(
                runTeardown,
                publishResult({ error: "Session process bus overloaded" }),
              );
            }
            case "session.process.stop_local": {
              const publishResult = (error?: string) =>
                bus
                  .publish({
                    kind: "session.process.stop_local.result",
                    request_id: message.request_id,
                    ...(error !== undefined ? { error } : {}),
                  })
                  .pipe(Effect.catch(() => Effect.void));
              const runStopLocal = Effect.gen(function* () {
                const error = yield* Effect.tryPromise({
                  try: () =>
                    teardown
                      ? teardown
                          .stopLocalSessionBackends(
                            message.conversation_id,
                            message.session_id,
                          )
                          .then(() => undefined)
                      : Promise.resolve("SessionProcess host unavailable"),
                  catch: (err) =>
                    err instanceof Error ? err.message : String(err),
                }).pipe(Effect.catch((err) => Effect.succeed(err)));
                yield* publishResult(error);
              });
              return pool.dispatch(
                runStopLocal,
                publishResult("Session process bus overloaded"),
              );
            }
            case "session.process.kill_panes": {
              const publishResult = (killed: number, error?: string) =>
                bus
                  .publish({
                    kind: "session.process.kill_panes.result",
                    request_id: message.request_id,
                    killed,
                    ...(error !== undefined ? { error } : {}),
                  })
                  .pipe(Effect.catch(() => Effect.void));
              const runKillPanes = Effect.gen(function* () {
                const outcome = yield* Effect.tryPromise({
                  try: (): Promise<{ killed: number; error?: string }> =>
                    teardown
                      ? teardown
                          .killLocalPanesForConversation(
                            message.conversation_id,
                            message.session_id_hint,
                            message.context,
                          )
                          .then((killed) => ({ killed }))
                      : Promise.resolve({
                          killed: 0,
                          error: "SessionProcess host unavailable",
                        }),
                  catch: (err): { killed: number; error?: string } => ({
                    killed: 0,
                    error: err instanceof Error ? err.message : String(err),
                  }),
                }).pipe(Effect.catch((err) => Effect.succeed(err)));
                yield* publishResult(outcome.killed, outcome.error);
              });
              return pool.dispatch(
                runKillPanes,
                publishResult(0, "Session process bus overloaded"),
              );
            }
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
          ),
          { startImmediately: true },
        );

        return SessionProcess.of({
          registerOpportunistic,
          reconcileLiveness,
          validateCache,
          reapOrphanedTmuxClients,
          forgetSession,
          killLocalPanesForConversation,
          killConversationBackends,
          killConversationBackendsForAgentSwitch,
          stopLocalSessionBackends,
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
          sessionProcessOwnership: (sessionId, opts) =>
            requireReady().ownership.sessionProcessOwnership(sessionId, opts),
          acquireSessionProcessOwnership: (sessionId, signal) =>
            requireReady().ownership.acquireSessionProcessOwnership(
              sessionId,
              signal,
            ),
          classifySharedPidSessions: (sessionIds, signal) =>
            requireReady().ownership.classifySharedPidSessions(
              sessionIds,
              signal,
            ),
          hasCodexOwnershipRollout: (sessionId, signal) =>
            requireReady().ownership.hasCodexOwnershipRollout(
              sessionId,
              signal,
            ),
          clearOwnershipCacheSync: () => requireReady().ownership.clear(),
          derivedPaneNamesForConversation: (conversationId) =>
            requireReady().teardown.derivedPaneNamesForConversation(
              conversationId,
            ),
          paneFollowsFleet: (conversationId) =>
            requireReady().teardown.paneFollowsFleet(conversationId),
        });
      }),
    );
  }
}

export { SupervisorBus } from "@codecast/edge-supervisor/effect";
