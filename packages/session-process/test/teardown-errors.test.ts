import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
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
      clearConversationDeliveryAndResumeState: async () => {},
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
      learnSessionFile: () => {},
      readCodexSessionMetaHead: () => "",
      readCodexSessionMetaHeadAsync: async () => "",
      extractCodexSessionMetadata: () => null,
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
            createSessionProcessService({ host: bareHost }),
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
            createSessionProcessService({ host }),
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
});
