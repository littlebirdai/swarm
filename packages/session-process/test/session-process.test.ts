import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import { SessionProcess, SupervisorBus } from "../src/effect";
import { sessionProcessServiceLayer } from "../src/service-layer";
import {
  createSessionProcessService,
  describeProcessIdentity,
  indexHookClaims,
  orphanedTmuxClientPids,
  processLookupAllowsCwdFallback,
  sessionProcessGrepToken,
  type CachedSessionProcess,
  type SessionProcessHost,
} from "../src/index";

function createTestHost(
  configDir: string,
  overrides: Partial<SessionProcessHost> = {},
): {
  host: SessionProcessHost;
  logs: string[];
  processCache: Map<string, CachedSessionProcess>;
  registered: Array<{
    sessionId: string;
    pid: number;
    tmuxSession?: string;
    conversationId?: string;
  }>;
} {
  const logs: string[] = [];
  const processCache =
    overrides.processCache ?? new Map<string, CachedSessionProcess>();
  const registered: Array<{
    sessionId: string;
    pid: number;
    tmuxSession?: string;
    conversationId?: string;
  }> = [];

  const host: SessionProcessHost = {
    configDir,
    homeDir: () => configDir,
    platform: "darwin",
    safeEnv: process.env,
    log: (message) => logs.push(message),
    shortId: (id) => id.slice(0, 8),
    execCommand: async () => ({ stdout: "" }),
    execFile: async () => ({ stdout: "" }),
    hasTmux: () => false,
    tmuxExec: async () => ({ stdout: "" }),
    findTmuxPaneForTty: async () => null,
    findTmuxSessionsById: async () => [],
    isTmuxSessionMissingError: () => false,
    classifyTmuxLiveness: () => null,
    isRecognizedAgentComm: (comm) =>
      comm.includes("claude") || comm.includes("bun"),
    normalizeTty: (tty) => (tty.startsWith("/dev/") ? tty : `/dev/${tty}`),
    terminalProgramOf: () => undefined,
    terminalProgramOnTty: async () => undefined,
    argvSessionId: (argv) => {
      const m = argv.match(/(?:--resume|--session-id)\s+([a-f0-9-]{8,})/i);
      return m ? m[1]! : null;
    },
    processStartSecFromEtime: () => 1_700_000_000,
    processDeclaredSessionId: (identity) =>
      identity.claims[0]?.sessionId ?? identity.argvId,
    judgeProcessIdentity: ({ sessionId, argvId, claims }) => {
      const declared = claims[0]?.sessionId ?? argvId;
      if (!declared) return { verdict: "unknown", declared: null };
      return declared === sessionId
        ? { verdict: "owned", declared }
        : { verdict: "foreign", declared };
    },
    registrationPredatesProcess: () => false,
    registeredTerminalFor: () => undefined,
    registrySupersedesCachedPid: () => false,
    isStaleLaunchToken: () => false,
    agentBinaryFor: (agentType) =>
      agentType === "antigravity" ? "agy" : agentType,
    isResumeInvocation: (_agentType, line) => line.includes("--resume"),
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
    registerManagedSession: async (
      sessionId,
      pid,
      tmuxSession,
      conversationId,
    ) => {
      registered.push({ sessionId, pid, tmuxSession, conversationId });
      return {};
    },
    listManagedSessions: async () => [],
    isInWakeGrace: () => false,
    ownsCodexThread: () => false,
    processCache,
    ...overrides,
  };

  return { host, logs, processCache, registered };
}

async function waitForCondition(
  check: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for condition");
}

it.effect(
  "SessionProcess dispatches reconcile, validate, and forget via SupervisorBus",
  () =>
    Effect.gen(function* () {
      const dir = mkdtempSync(join(tmpdir(), "session-proc-bus-"));
      try {
        let listed = 0;
        const { host, processCache } = createTestHost(dir, {
          listManagedSessions: async () => {
            listed++;
            return [];
          },
        });
        const layer = sessionProcessServiceLayer({ host });
        yield* Effect.gen(function* () {
          const service = yield* SessionProcess;
          const bus = yield* SupervisorBus;
          service.cacheSessionProcess("sess-1", {
            pid: 999_999,
            tty: "/dev/ttys001",
            sessionId: "sess-1",
          });
          expect(processCache.has("sess-1")).toBe(true);

          yield* bus.publish({
            kind: "session.process.reconcile",
            platform: "darwin",
          });
          yield* Effect.promise(() => waitForCondition(() => listed === 1));

          yield* service.validateCache();
          yield* Effect.promise(() =>
            waitForCondition(() => !processCache.has("sess-1")),
          );

          service.cacheSessionProcess("sess-2", {
            pid: process.pid,
            tty: "/dev/ttys002",
            sessionId: "sess-2",
          });
          expect(processCache.has("sess-2")).toBe(true);
          yield* service.forgetSession("sess-2");
          expect(processCache.has("sess-2")).toBe(false);
        }).pipe(Effect.provide(layer));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }),
);

test("facade caches, forgets dead registry claims, and reconciles tmux panes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "session-proc-facade-"));
  const registryDir = join(dir, "session-registry");
  mkdirSync(registryDir, { recursive: true });
  const deadClaim = {
    pid: 999_999,
    tty: "ttys009",
    ts: 1_700_000_000,
    term: "ghostty",
  };
  writeFileSync(
    join(registryDir, "dead-session-1.json"),
    JSON.stringify(deadClaim),
  );

  const { host, processCache, registered } = createTestHost(dir, {
    hasTmux: () => true,
    tmuxExec: async (args) => {
      if (args[0] === "list-panes" && args[1] === "-a") {
        return { stdout: `cc-test ${process.pid} /dev/ttys007\n` };
      }
      return { stdout: "" };
    },
    execCommand: async (cmd) => {
      if (cmd.includes("999999")) return { stdout: "" };
      if (cmd.startsWith("ps -o comm=")) return { stdout: "claude\n" };
      if (cmd.startsWith("ps -o etime="))
        return { stdout: "01:00 claude --resume live-session-1\n" };
      return { stdout: "" };
    },
    listManagedSessions: async () => [
      { session_id: "live-session-1", tmux_session: "cc-test" },
    ],
  });

  const service = await createSessionProcessService({ host });
  try {
    const missing = await service.findSessionProcess(
      "dead-session-1",
      "claude",
    );
    expect(missing).toBeNull();
    expect(service.getDeadClaim("dead-session-1")).toEqual(deadClaim);

    await service.runReconcileNow("darwin");
    const cached = await service.getCachedSessionProcess("live-session-1");
    expect(cached).toEqual({
      pid: process.pid,
      tty: "/dev/ttys007",
      sessionId: "live-session-1",
      termProgram: undefined,
    });
    expect(processCache.get("live-session-1")?.tmuxTarget).toBe("cc-test");
    await waitForCondition(() => registered.length === 1);
    expect(registered[0]).toEqual({
      sessionId: "live-session-1",
      pid: process.pid,
      tmuxSession: "cc-test",
      conversationId: undefined,
    });
  } finally {
    await service.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pure process helpers match orphaned tmux clients, grep tokens, and hook claims", async () => {
  expect(
    orphanedTmuxClientPids([
      "100 1 tmux has-session -t foo",
      "101 1 tmux attach -t foo",
      "102 42 tmux kill-session -t bar",
    ]),
  ).toEqual([{ pid: 100, args: "tmux has-session -t foo" }]);

  expect(sessionProcessGrepToken("codex", "claude")).toBe("codex");
  expect(sessionProcessGrepToken("antigravity", "claude")).toBe("agy");
  expect(sessionProcessGrepToken("muse", "claude")).toBe("muse-bin");
  expect(sessionProcessGrepToken("pi", "claude")).toBe("pi-coding-agent");
  expect(processLookupAllowsCwdFallback("codex")).toBe(false);
  expect(processLookupAllowsCwdFallback("claude")).toBe(true);

  const dir = mkdtempSync(join(tmpdir(), "hook-claims-"));
  const sessionUuid = "01a0a5ef-542d-7bc2-8cd1-04c47bd459db";
  try {
    const now = Date.now();
    writeFileSync(
      join(dir, `${sessionUuid}.json`),
      JSON.stringify({ pid: 1234, ts: Math.floor(now / 1000), term: "iterm2" }),
    );
    const indexed = await indexHookClaims(dir, new Map(), now);
    expect(indexed.byPid.get(1234)?.[0]?.sessionId).toBe(sessionUuid);

    const identity = await describeProcessIdentity(1234, {
      exec: async () => ({ stdout: `05:00 claude --resume ${sessionUuid}\n` }),
      claims: async () => indexed.byPid.get(1234) ?? [],
      now: () => now,
    });
    expect(identity.argvId).toBe(sessionUuid);
    expect(identity.claims).toHaveLength(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
