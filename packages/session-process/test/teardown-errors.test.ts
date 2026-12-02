import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import { adjust } from "effect/testing/TestClock";
import {
  SessionProcess,
  SessionTeardownError,
  SupervisorBus,
} from "../src/effect";
import { sessionProcessServiceLayer } from "../src/service-layer";
import { withSharedBus } from "./with-shared-bus";
import {
  createSessionProcessService,
  type CachedSessionProcess,
  type SessionProcessHost,
} from "../src/index";

function createMinimalHost(
  dir: string,
  overrides: Partial<SessionProcessHost> = {},
): SessionProcessHost {
  const processCache = new Map<string, CachedSessionProcess>();
  const resumeSessionCache = new Map<string, string>();
  return {
    configDir: dir,
    homeDir: () => dir,
    platform: "darwin",
    safeEnv: process.env,
    log: () => {},
    shortId: (id) => id.slice(0, 8),
    execCommand: async () => ({ stdout: "" }),
    execFile: async () => ({ stdout: "" }),
    hasTmux: () => true,
    tmuxExec: async () => ({ stdout: "" }),
    findTmuxPaneForTty: async () => null,
    findTmuxSessionsById: async () => [],
    isTmuxSessionMissingError: () => false,
    classifyTmuxLiveness: () => null,
    isRecognizedAgentComm: () => true,
    normalizeTty: (tty) => (tty.startsWith("/dev/") ? tty : `/dev/${tty}`),
    terminalProgramOf: () => undefined,
    terminalProgramOnTty: async () => undefined,
    argvSessionId: () => null,
    processStartSecFromEtime: () => 1_700_000_000,
    processDeclaredSessionId: () => null,
    judgeProcessIdentity: () => ({ verdict: "unknown", declared: null }),
    registrationPredatesProcess: () => false,
    registeredTerminalFor: () => undefined,
    registrySupersedesCachedPid: () => false,
    isStaleLaunchToken: () => false,
    agentBinaryFor: (agentType) => agentType,
    isResumeInvocation: () => false,
    hasCodexSessionFileOpen: () => false,
    choosePreferredCodexCandidate: (candidates) => candidates[0] ?? null,
    findCursorCliChat: async () => null,
    pidsWithFileOpen: async () => [],
    isDaemonGuessForSubagent: () => false,
    findSessionJsonlPath: () => null,
    readFileHeadLines: () => "",
    extractCwd: () => null,
    extractCodexCwd: () => null,
    cwdMatchCandidates: async () => ({ candidates: [], unclaimed: [] }),
    lsofCwds: async () => new Map(),
    sessionRegistryProcessAlive: () => false,
    hasManagedHeartbeat: () => false,
    ensureManagedHeartbeat: () => {},
    readConversationCache: () => ({}),
    registerManagedSession: async () => ({}),
    listManagedSessions: async () => [],
    isInWakeGrace: () => false,
    ownsCodexThread: () => false,
    processCache,
    teardown: {
      localAgentClientIds: ["claude"],
      validateTmuxTarget: () => true,
      getTmuxSessionOption: async () => null,
      killTmuxSessionAndTree: async () => {
        throw new Error("tmux kill boom");
      },
      reapPidTree: async () => 0,
      isPidAlive: () => false,
      detectSessionAgentType: () => "claude",
      buildReverseConversationCache: () => ({}),
      startedSessionTmuxFor: () => undefined,
      persistedAppServerCwdFor: () => undefined,
      claudeSdkCwdFor: () => undefined,
      forgetClaudeSdkSession: async () => {},
      teardownConversationBackendsLive: async () => {
        throw new Error("live teardown boom");
      },
      forgetProcessExecutionConversation: () => {},
      markSessionCompletedAndStopStatus: () => {},
      sendStoppedAgentStatus: () => {},
      tmuxPaneCwd: async () => undefined,
      reapOrphanEngines: async () => {},
      clearSessionTrackingForKill: () => {},
      clearSessionRuntimeTracking: () => {},
      clearConversationResumeState: async () => {},
      releaseSessionMadeWorktrees: async () => {},
      releaseSessionWorktree: async () => ({ action: "skipped" }),
      resumeSessionCache,
      paneFollowsFleetAccount: () => ({ matched: false, followsFleet: false }),
      planSessionTeardown: () => ({
        reapPidTree: false,
        killCachedResumeTmux: false,
      }),
    },
    ownership: {
      isSessionFileIndexReady: () => true,
      sessionFileIndexHome: () => dir,
      sessionFileIndexGeneration: () => 1,
      getCodexRolloutPath: () => undefined,
      hasCodexRolloutPath: () => false,
      getSessionFileEntry: () => undefined,
      ensureSessionFileIndex: async () => {},
      findSessionFile: () => null,
      freshSessionObservation: async () => null,
      readCodexSessionMetaHead: () => "",
      readCodexSessionMetaHeadAsync: async () => "",
      extractCodexSessionMetadata: () => undefined,
      classifyProcessOwnership: () => "unknown",
      walkCodexRollouts: async () => new Map(),
      createScanCancelledError: (message) => new Error(message),
      runBounded: async () => {},
    },
    ...overrides,
  };
}

describe("session teardown error propagation", () => {
  it.effect(
    "missing ownership or teardown host fails instead of answering false or empty",
    () =>
      Effect.gen(function* () {
        const dir = mkdtempSync(join(tmpdir(), "teardown-missing-host-"));
        try {
          const base = createMinimalHost(dir);
          const { ownership: _own, teardown: _td, ...bareHost } = base;
          const service = yield* Effect.promise(() =>
            withSharedBus((bus) =>
              createSessionProcessService({ bus, host: bareHost }),
            ),
          );
          try {
            expect(() =>
              service.derivedPaneNamesForConversation("conv_1"),
            ).toThrow("SessionProcess teardown host unavailable");
            let rejected: unknown = null;
            yield* Effect.promise(() =>
              service.hasCodexOwnershipRollout("sess-1").catch((err) => {
                rejected = err;
              }),
            );
            expect(rejected).toBeInstanceOf(Error);
            expect((rejected as Error).message).toBe(
              "Session ownership host unavailable",
            );
          } finally {
            yield* Effect.promise(() => service.dispose());
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "killLocalPanesForConversation and stopLocalSessionBackends reject on teardown host failures and honor AbortSignal",
    () =>
      Effect.gen(function* () {
        const dir = mkdtempSync(join(tmpdir(), "teardown-fail-"));
        try {
          const sid = "77777777-7777-4777-8777-777777777777";
          const host = createMinimalHost(dir);
          const service = yield* Effect.promise(() =>
            withSharedBus((bus) => createSessionProcessService({ bus, host })),
          );
          try {
            let panesErr: unknown = null;
            yield* Effect.promise(() =>
              service
                .killLocalPanesForConversation("conv_failconv0000", sid, "TEST")
                .catch((err) => {
                  panesErr = err;
                }),
            );
            expect(String(panesErr)).toContain("tmux kill boom");

            let stopErr: unknown = null;
            yield* Effect.promise(() =>
              service
                .stopLocalSessionBackends("conv_failconv0000", sid)
                .catch((err) => {
                  stopErr = err;
                }),
            );
            expect(String(stopErr)).toContain("live teardown boom");

            const aborted = new AbortController();
            aborted.abort();
            let sharedErr: unknown = null;
            yield* Effect.promise(() =>
              service
                .classifySharedPidSessions([sid], aborted.signal)
                .catch((err) => {
                  sharedErr = err;
                }),
            );
            expect(sharedErr).not.toBeNull();

            let rolloutErr: unknown = null;
            yield* Effect.promise(() =>
              service
                .hasCodexOwnershipRollout(sid, aborted.signal)
                .catch((err) => {
                  rolloutErr = err;
                }),
            );
            expect(rolloutErr).not.toBeNull();
          } finally {
            yield* Effect.promise(() => service.dispose());
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "ignores missing tmux servers during session-id lookup but propagates real kill and lookup errors",
    () =>
      Effect.gen(function* () {
        const dir = mkdtempSync(join(tmpdir(), "teardown-tmux-err-"));
        try {
          const sid = "88888888-8888-4888-8888-888888888888";
          let hasTmux = true;
          let lookupErr: Error | null = new Error(
            "no server running on /tmp/tmux",
          );
          let sessions: string[] = [];
          const base = createMinimalHost(dir, {
            hasTmux: () => hasTmux,
            isTmuxSessionMissingError: (err) =>
              err instanceof Error && err.message.includes("no server running"),
            tmuxExec: async () => {
              throw new Error("no server running");
            },
            findTmuxSessionsById: async () => {
              if (lookupErr) throw lookupErr;
              return sessions;
            },
          });
          base.teardown!.teardownConversationBackendsLive = async () => ({
            killedAppServer: false,
            killedTmux: false,
            killedSdk: undefined,
          });
          const service = yield* Effect.promise(() =>
            withSharedBus((bus) =>
              createSessionProcessService({ bus, host: base }),
            ),
          );
          try {
            expect(
              yield* Effect.promise(() =>
                service.killLocalPanesForConversation("conv_1", sid, "TEST"),
              ),
            ).toBe(0);
            yield* Effect.promise(() =>
              service.stopLocalSessionBackends("conv_1", sid),
            );

            hasTmux = false;
            lookupErr = new Error("should not call findTmuxSessionsById");
            expect(
              yield* Effect.promise(() =>
                service.killLocalPanesForConversation("conv_1", sid, "TEST"),
              ),
            ).toBe(0);
            yield* Effect.promise(() =>
              service.stopLocalSessionBackends("conv_1", sid),
            );

            hasTmux = true;
            lookupErr = null;
            sessions = ["cc-claude-matched"];
            let killErr: unknown = null;
            yield* Effect.promise(() =>
              service
                .killLocalPanesForConversation("conv_1", sid, "TEST")
                .catch((err) => {
                  killErr = err;
                }),
            );
            expect(String(killErr)).toContain("tmux kill boom");

            let stopKillErr: unknown = null;
            yield* Effect.promise(() =>
              service.stopLocalSessionBackends("conv_1", sid).catch((err) => {
                stopKillErr = err;
              }),
            );
            expect(String(stopKillErr)).toContain("tmux kill boom");
          } finally {
            yield* Effect.promise(() => service.dispose());
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "SessionProcess surfaces bus overload and bus timeout errors for killLocalPanesForConversation and stopLocalSessionBackends",
    () =>
      Effect.gen(function* () {
        const dir = mkdtempSync(join(tmpdir(), "teardown-bus-fail-"));
        try {
          let releaseSlow!: () => void;
          const slowGate = new Promise<void>((resolve) => {
            releaseSlow = resolve;
          });
          const host = createMinimalHost(dir, {
            tmuxExec: async () => {
              throw new Error("can't find session");
            },
            findTmuxSessionsById: async () => {
              await slowGate;
              return [];
            },
          });
          host.teardown!.teardownConversationBackendsLive = async () => ({
            killedAppServer: false,
            killedTmux: false,
            killedSdk: undefined,
          });
          const layer = sessionProcessServiceLayer(
            {
              host,
              limits: { maxConcurrent: 1, handlerTimeoutMs: 120_000 },
            },
            SupervisorBus.layer,
          );
          yield* Effect.gen(function* () {
            const service = yield* SessionProcess;
            const firstFiber = yield* Effect.forkChild(
              Effect.result(
                service.killLocalPanesForConversation(
                  "conv_slow",
                  "sess-slow",
                  "TEST",
                ),
              ),
              { startImmediately: true },
            );

            const overloadKill = yield* Effect.result(
              service.killLocalPanesForConversation(
                "conv_over",
                "sess-over",
                "TEST",
              ),
            );
            expect(Result.isFailure(overloadKill)).toBe(true);
            if (Result.isFailure(overloadKill)) {
              expect(overloadKill.failure).toBeInstanceOf(SessionTeardownError);
              expect(overloadKill.failure.message).toBe(
                "Session process bus overloaded",
              );
            }

            const overloadStop = yield* Effect.result(
              service.stopLocalSessionBackends("conv_over", "sess-over"),
            );
            expect(Result.isFailure(overloadStop)).toBe(true);
            if (Result.isFailure(overloadStop)) {
              expect(overloadStop.failure).toBeInstanceOf(SessionTeardownError);
              expect(overloadStop.failure.message).toBe(
                "Session process bus overloaded",
              );
            }

            yield* adjust("91 seconds");
            const timeoutOutcome = yield* Fiber.join(firstFiber);
            expect(Result.isFailure(timeoutOutcome)).toBe(true);
            if (Result.isFailure(timeoutOutcome)) {
              expect(timeoutOutcome.failure._tag).toBe("BusTimeoutError");
            }

            releaseSlow();
            yield* adjust("30 seconds");

            let releaseStop!: () => void;
            const stopGate = new Promise<void>((resolve) => {
              releaseStop = resolve;
            });
            host.findTmuxSessionsById = async () => {
              await stopGate;
              return [];
            };
            const stopFiber = yield* Effect.forkChild(
              Effect.result(
                service.stopLocalSessionBackends("conv_slow_2", "sess-slow-2"),
              ),
              { startImmediately: true },
            );
            yield* adjust("91 seconds");
            const stopTimeout = yield* Fiber.join(stopFiber);
            expect(Result.isFailure(stopTimeout)).toBe(true);
            if (Result.isFailure(stopTimeout)) {
              expect(stopTimeout.failure._tag).toBe("BusTimeoutError");
            }
            releaseStop();
          }).pipe(Effect.provide(layer));
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }),
  );
});
