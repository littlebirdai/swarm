import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import { currentTimeMillis } from "effect/Clock";
import * as Effect from "effect/Effect";
import { adjust, setTime } from "effect/testing/TestClock";
import { SessionProcess, SupervisorBus } from "../src/effect";
import { sessionProcessServiceLayer } from "../src/service-layer";
import { withSharedBus } from "./with-shared-bus";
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

function createSignal<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function testArgvSessionId(argv: string): string | null {
  const match = argv.match(/(?:--resume|--session-id)\s+([a-f0-9-]{8,})/i);
  return match ? match[1]! : null;
}

function testProcessStartSecFromEtime(): number {
  return 1_700_000_000;
}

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
  killed: Array<{ pid: number; signal?: NodeJS.Signals }>;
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
  const killed: Array<{ pid: number; signal?: NodeJS.Signals }> = [];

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
    classifyTmuxLiveness: ({ panePid, agent }) => {
      if (panePid === "gone") return false;
      if (panePid === null) return null;
      return typeof agent === "number";
    },
    isRecognizedAgentComm: (comm) =>
      comm.includes("claude") ||
      comm.includes("bun") ||
      comm.includes("cursor"),
    normalizeTty: (tty) => (tty.startsWith("/dev/") ? tty : `/dev/${tty}`),
    terminalProgramOf: () => undefined,
    terminalProgramOnTty: async () => undefined,
    argvSessionId: testArgvSessionId,
    processStartSecFromEtime: testProcessStartSecFromEtime,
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
    killProcess: (pid, signal) => {
      killed.push({ pid, signal });
    },
    processCache,
    ...overrides,
  };

  return { host, logs, processCache, registered, killed };
}

describe("session-process", () => {
  it.effect(
    "SessionProcess dispatches reconcile, validate, reap_orphans, and forget via SupervisorBus",
    () =>
      Effect.gen(function* () {
        const dir = mkdtempSync(join(tmpdir(), "session-proc-bus-"));
        try {
          const reconciled = createSignal();
          const validated = createSignal();
          const reaped = createSignal();
          const { host, processCache, killed } = createTestHost(dir, {
            listManagedSessions: async () => {
              reconciled.resolve();
              return [];
            },
            execFile: async (file) => {
              if (file === "ps") {
                return {
                  stdout: [
                    "100 1 tmux has-session -t stale",
                    "101 1 tmux attach -t live",
                  ].join("\n"),
                };
              }
              return { stdout: "" };
            },
            killProcess: (pid, signal) => {
              killed.push({ pid, signal });
              reaped.resolve();
            },
            execCommand: async (cmd) => {
              if (cmd.includes(`-p ${process.pid}`)) {
                validated.resolve();
                return { stdout: "claude\n" };
              }
              return { stdout: "" };
            },
          });
          const layer = sessionProcessServiceLayer(
            { host },
            SupervisorBus.layer,
          );
          yield* Effect.gen(function* () {
            const service = yield* SessionProcess;
            const bus = yield* SupervisorBus;
            service.cacheSessionProcess("sess-1", {
              pid: 999_999,
              tty: "/dev/ttys001",
              sessionId: "sess-1",
            });
            service.cacheSessionProcess("sess-live", {
              pid: process.pid,
              tty: "/dev/ttys003",
              sessionId: "sess-live",
            });
            expect(processCache.has("sess-1")).toBe(true);

            yield* bus.publish({
              kind: "session.process.reconcile",
              platform: "darwin",
            });
            yield* Effect.promise(() => reconciled.promise);

            yield* service.validateCache();
            yield* Effect.promise(() => validated.promise);
            expect(processCache.has("sess-1")).toBe(false);

            yield* bus.publish({ kind: "session.process.reap_orphans" });
            yield* Effect.promise(() => reaped.promise);
            expect(killed).toEqual([{ pid: 100, signal: "SIGKILL" }]);

            expect(processCache.has("sess-live")).toBe(true);
            yield* service.forgetSession("sess-live");
            expect(processCache.has("sess-live")).toBe(false);
          }).pipe(Effect.provide(layer));
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "getCachedSessionProcess reuses entries until 30s TTL expires on TestClock",
    () =>
      Effect.gen(function* () {
        const dir = mkdtempSync(join(tmpdir(), "session-proc-ttl-"));
        try {
          yield* setTime(1_700_000_000_000);
          let nowMs = yield* currentTimeMillis;
          let probeCount = 0;
          let probeComm = "claude";
          const { host, processCache } = createTestHost(dir, {
            now: () => nowMs,
            execCommand: async (cmd) => {
              if (cmd.startsWith("ps -o comm=")) {
                probeCount++;
                return { stdout: `${probeComm}\n` };
              }
              return { stdout: "" };
            },
          });
          const layer = sessionProcessServiceLayer(
            { host },
            SupervisorBus.layer,
          );
          yield* Effect.gen(function* () {
            const service = yield* SessionProcess;
            service.cacheSessionProcess("sess-ttl", {
              pid: process.pid,
              tty: "/dev/ttys004",
              sessionId: "sess-ttl",
            });

            yield* adjust("29 seconds");
            nowMs = yield* currentTimeMillis;
            const beforeExpiry = yield* Effect.promise(() =>
              service.getCachedSessionProcess("sess-ttl"),
            );
            expect(beforeExpiry?.pid).toBe(process.pid);
            expect(probeCount).toBe(0);

            yield* adjust("2 seconds");
            nowMs = yield* currentTimeMillis;
            const afterExpiryValid = yield* Effect.promise(() =>
              service.getCachedSessionProcess("sess-ttl"),
            );
            expect(afterExpiryValid?.pid).toBe(process.pid);
            expect(probeCount).toBe(1);

            probeComm = "zsh";
            yield* adjust("31 seconds");
            nowMs = yield* currentTimeMillis;
            const evicted = yield* Effect.promise(() =>
              service.getCachedSessionProcess("sess-ttl"),
            );
            expect(evicted).toBeNull();
            expect(processCache.has("sess-ttl")).toBe(false);
          }).pipe(Effect.provide(layer));
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "tmuxAgentLiveness returns false for missing/foreign panes, null on errors, and true while caching live agents",
    () =>
      Effect.gen(function* () {
        const dir = mkdtempSync(join(tmpdir(), "session-proc-live-"));
        try {
          const registeredSignal = createSignal();
          let mode: "gone" | "error" | "foreign" | "alive" = "gone";
          const { host, processCache, registered } = createTestHost(dir, {
            hasTmux: () => true,
            isTmuxSessionMissingError: (err) =>
              err instanceof Error &&
              err.message.includes("can't find session"),
            tmuxExec: async () => {
              if (mode === "gone") throw new Error("can't find session");
              if (mode === "error") throw new Error("tmux server timeout");
              if (mode === "foreign") {
                return { stdout: `${process.pid} /dev/ttys008 zsh\n` };
              }
              return { stdout: `${process.pid} /dev/ttys008 claude\n` };
            },
            execCommand: async (cmd) => {
              if (cmd.startsWith("ps -o comm=")) {
                return { stdout: "claude\n" };
              }
              if (cmd.startsWith("ps -o etime=")) {
                return {
                  stdout:
                    mode === "foreign"
                      ? "01:00 claude --resume bbbbbbbb-1111-2222-3333-444444444444\n"
                      : "01:00 claude --resume aaaaaaaa-1111-2222-3333-444444444444\n",
                };
              }
              return { stdout: "" };
            },
            registerManagedSession: async (
              sessionId,
              pid,
              tmuxSession,
              conversationId,
            ) => {
              registered.push({ sessionId, pid, tmuxSession, conversationId });
              registeredSignal.resolve();
              return {};
            },
          });

          const service = yield* Effect.promise(() =>
            withSharedBus((bus) => createSessionProcessService({ bus, host })),
          );
          try {
            expect(
              yield* Effect.promise(() =>
                service.tmuxAgentLiveness(
                  "cc-sess",
                  "aaaaaaaa-1111-2222-3333-444444444444",
                ),
              ),
            ).toBe(false);

            mode = "error";
            expect(
              yield* Effect.promise(() =>
                service.tmuxAgentLiveness(
                  "cc-sess",
                  "aaaaaaaa-1111-2222-3333-444444444444",
                ),
              ),
            ).toBeNull();

            mode = "foreign";
            expect(
              yield* Effect.promise(() =>
                service.tmuxAgentLiveness(
                  "cc-sess",
                  "aaaaaaaa-1111-2222-3333-444444444444",
                ),
              ),
            ).toBe(false);

            mode = "alive";
            expect(
              yield* Effect.promise(() =>
                service.tmuxAgentLiveness(
                  "cc-sess",
                  "aaaaaaaa-1111-2222-3333-444444444444",
                ),
              ),
            ).toBe(true);
            expect(
              processCache.get("aaaaaaaa-1111-2222-3333-444444444444")?.pid,
            ).toBe(process.pid);
            expect(
              processCache.get("aaaaaaaa-1111-2222-3333-444444444444")
                ?.tmuxTarget,
            ).toBe("cc-sess");
            yield* Effect.promise(() => registeredSignal.promise);
            expect(registered).toHaveLength(1);
          } finally {
            yield* Effect.promise(() => service.dispose());
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "Strategy B finds cursor store and tmux child pids, and Strategy C finds CWD matches while skipping subagents",
    () =>
      Effect.gen(function* () {
        const dir = mkdtempSync(join(tmpdir(), "session-proc-strat-"));
        try {
          const jsonlFile = join(dir, "sess-cwd.jsonl");
          writeFileSync(jsonlFile, '{"cwd":"/tmp/work"}\n');
          const subagentJsonl = join(dir, "agent-sub.jsonl");
          writeFileSync(subagentJsonl, '{"cwd":"/tmp/work"}\n');
          const nowMs = 1_700_000_000_000;
          utimesSync(
            jsonlFile,
            new Date(nowMs - 5_000),
            new Date(nowMs - 5_000),
          );

          const { host, processCache } = createTestHost(dir, {
            now: () => nowMs,
            findCursorCliChat: async (_home, sid) =>
              sid === "sess-cursor" ? { dir: join(dir, "cursor-chat") } : null,
            pidsWithFileOpen: async () => [4242],
            findTmuxSessionsById: async (sid) =>
              sid === "sess-tmux-b" ? ["cc-tmux-b"] : [],
            tmuxExec: async () => ({ stdout: "/dev/ttys012 5000\n" }),
            execCommand: async (cmd) => {
              if (cmd.includes("-p 4242")) return { stdout: "ttys011\n" };
              if (cmd.startsWith("ps -o comm=")) return { stdout: "cursor\n" };
              if (cmd.startsWith("pgrep -P 5000")) return { stdout: "5001\n" };
              return { stdout: "" };
            },
            findSessionJsonlPath: (sid) =>
              sid === "sess-cwd" ? jsonlFile : null,
            readFileHeadLines: () => '{"cwd":"/tmp/work"}',
            extractCwd: () => "/tmp/work",
            cwdMatchCandidates: async () => ({
              candidates: [{ pid: 6001, tty: "/dev/ttys013" }],
              unclaimed: [{ pid: 6001, tty: "/dev/ttys013" }],
            }),
            isDaemonGuessForSubagent: (sid) => sid === "sess-subagent",
          });

          const service = yield* Effect.promise(() =>
            withSharedBus((bus) => createSessionProcessService({ bus, host })),
          );
          try {
            const cursorResult = yield* Effect.promise(() =>
              service.findSessionProcess("sess-cursor", "cursor"),
            );
            expect(cursorResult?.pid).toBe(4242);

            const tmuxResult = yield* Effect.promise(() =>
              service.findSessionProcess("sess-tmux-b", "claude"),
            );
            expect(tmuxResult).toEqual({
              pid: 5001,
              tty: "/dev/ttys012",
              sessionId: "sess-tmux-b",
            });
            expect(processCache.get("sess-tmux-b")?.tmuxTarget).toBe(
              "cc-tmux-b:0.0",
            );

            const cwdResult = yield* Effect.promise(() =>
              service.findSessionProcess("sess-cwd", "claude"),
            );
            expect(cwdResult).toEqual({
              pid: 6001,
              tty: "/dev/ttys013",
              sessionId: "sess-cwd",
            });

            const registryDir = join(dir, "session-registry");
            mkdirSync(registryDir, { recursive: true });
            writeFileSync(
              join(registryDir, "sess-subagent.json"),
              JSON.stringify({ pid: process.pid, src: "daemon" }),
            );
            const subagentResult = yield* Effect.promise(() =>
              service.findSessionProcess("sess-subagent", "claude"),
            );
            expect(subagentResult).toBeNull();
          } finally {
            yield* Effect.promise(() => service.dispose());
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "facade tracks tmux registration only when sent, forwards AbortSignal, and refuses calls after dispose",
    () =>
      Effect.gen(function* () {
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

        let syncReady = false;
        const registeredSignal = createSignal();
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
          registerManagedSession: (
            sessionId,
            pid,
            tmuxSession,
            conversationId,
          ) => {
            if (!syncReady) return undefined;
            registered.push({ sessionId, pid, tmuxSession, conversationId });
            registeredSignal.resolve();
            return Promise.resolve({});
          },
        });

        const service = yield* Effect.promise(() =>
          withSharedBus((bus) => createSessionProcessService({ bus, host })),
        );
        try {
          const missing = yield* Effect.promise(() =>
            service.findSessionProcess("dead-session-1", "claude"),
          );
          expect(missing).toBeNull();
          expect(service.getDeadClaim("dead-session-1")).toEqual(deadClaim);

          service.cacheSessionProcess(
            "deferred-reg",
            {
              pid: process.pid,
              tty: "/dev/ttys007",
              sessionId: "deferred-reg",
            },
            "cc-deferred",
          );
          expect(registered).toHaveLength(0);

          syncReady = true;
          service.cacheSessionProcess(
            "deferred-reg",
            {
              pid: process.pid,
              tty: "/dev/ttys007",
              sessionId: "deferred-reg",
            },
            "cc-deferred",
          );
          yield* Effect.promise(() => registeredSignal.promise);
          expect(registered[0]).toEqual({
            sessionId: "deferred-reg",
            pid: process.pid,
            tmuxSession: "cc-deferred",
            conversationId: undefined,
          });
          expect(processCache.get("deferred-reg")?.tmuxTarget).toBe(
            "cc-deferred",
          );

          const controller = new AbortController();
          controller.abort();
          let abortedError: unknown = null;
          yield* Effect.promise(() =>
            service
              .findSessionProcess("any", "claude", controller.signal)
              .catch((error) => {
                abortedError = error;
              }),
          );
          expect(abortedError).not.toBeNull();
        } finally {
          yield* Effect.promise(() => service.dispose());
        }

        expect(() => service.getDeadClaim("dead-session-1")).toThrow(
          "SessionProcess service disposed",
        );
        let disposedError: unknown = null;
        yield* Effect.promise(() =>
          service
            .findSessionProcess("after-dispose", "claude")
            .catch((error) => {
              disposedError = error;
            }),
        );
        expect(disposedError).toBeInstanceOf(Error);
        expect((disposedError as Error).message).toBe(
          "SessionProcess service disposed",
        );
        rmSync(dir, { recursive: true, force: true });
      }),
  );

  it.effect(
    "pure process helpers match orphaned tmux clients, grep tokens, and hook claims",
    () =>
      Effect.gen(function* () {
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
            JSON.stringify({
              pid: 1234,
              ts: Math.floor(now / 1000),
              term: "iterm2",
            }),
          );
          const indexed = yield* Effect.promise(() =>
            indexHookClaims(dir, new Map(), now),
          );
          expect(indexed.byPid.get(1234)?.[0]?.sessionId).toBe(sessionUuid);

          const identity = yield* Effect.promise(() =>
            describeProcessIdentity(1234, {
              exec: async () => ({
                stdout: `05:00 claude --resume ${sessionUuid}\n`,
              }),
              claims: async () => indexed.byPid.get(1234) ?? [],
              now: () => now,
              argvSessionId: testArgvSessionId,
              processStartSecFromEtime: testProcessStartSecFromEtime,
            }),
          );
          expect(identity.argvId).toBe(sessionUuid);
          expect(identity.claims).toHaveLength(1);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }),
  );
});
