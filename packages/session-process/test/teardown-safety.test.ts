import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import { SupervisorBus } from "../src/effect";
import { sessionProcessServiceLayer } from "../src/service-layer";
import { withSharedBus } from "./with-shared-bus";
import {
  createSessionProcessService,
  type CachedSessionProcess,
  type ProcessOwnershipState,
  type SessionProcessHost,
} from "../src/index";

function createTeardownHarness(opts: {
  dir: string;
  rollouts: Map<string, string[]>;
  rolloutMeta: Map<
    string,
    { id?: string; parentThreadId?: string; source?: unknown }
  >;
  processBySession: Map<string, { pid: number; tty: string; command: string }>;
  tmuxByTty?: Map<string, string>;
  tmuxBySessionId?: Map<string, string[]>;
  liveTmuxSessions?: Set<string>;
  conversationMap?: Record<string, string>;
  claudeSessionFiles?: Set<string>;
}) {
  const processCache = new Map<string, CachedSessionProcess>();
  const resumeSessionCache = new Map<string, string>();
  const reapedPids: number[] = [];
  const killedTmux: string[] = [];
  const clearedTracking: string[] = [];
  const clearedRuntime: string[] = [];
  const clearedDelivery: Array<{
    convId: string;
    sessionId?: string;
  }> = [];
  const liveTeardowns: string[] = [];
  const logs: string[] = [];

  const tmuxByTty = opts.tmuxByTty ?? new Map<string, string>();
  const tmuxBySessionId = opts.tmuxBySessionId ?? new Map<string, string[]>();
  const liveTmuxSessions = opts.liveTmuxSessions ?? new Set<string>();
  const conversationMap = opts.conversationMap ?? {};
  const claudeFiles = opts.claudeSessionFiles ?? new Set<string>();

  const codexRolloutIndex = new Map<string, string>();
  for (const [sid, paths] of opts.rollouts) {
    if (paths[0]) codexRolloutIndex.set(sid, paths[0]);
  }

  const host: SessionProcessHost = {
    configDir: opts.dir,
    homeDir: () => opts.dir,
    platform: "darwin",
    safeEnv: process.env,
    log: (msg) => logs.push(msg),
    shortId: (id) => id.slice(0, 12),
    execCommand: async (cmd) => {
      const psPid = cmd.match(/ps\b[^\n]*-p\s+(\d+)/);
      if (psPid) {
        const pid = Number(psPid[1]);
        for (const [, proc] of opts.processBySession) {
          if (proc.pid === pid) {
            if (cmd.includes("tty=")) return { stdout: `${proc.tty}\n` };
            if (cmd.includes("comm=")) return { stdout: "claude\n" };
            if (cmd.includes("etime=")) return { stdout: "01:00\n" };
            return { stdout: `${proc.pid} ${proc.tty} ${proc.command}\n` };
          }
        }
        return { stdout: "" };
      }
      const m = cmd.match(/pgrep\s+(?:-[fl]+\s+)?([^\s|]+)/);
      if (m) {
        const token = m[1]!;
        const lines: string[] = [];
        for (const [, proc] of opts.processBySession) {
          if (proc.command.includes(token)) {
            lines.push(`${proc.pid} ${proc.command}`);
          }
        }
        return { stdout: lines.join("\n") };
      }
      return { stdout: "" };
    },
    execFile: async (_file, args) => {
      if (args[0] === "-p") {
        const pid = Number(args[1]);
        for (const [sid, proc] of opts.processBySession) {
          if (proc.pid === pid) {
            return {
              stdout: `p${pid}\nn${opts.rollouts.get(sid)?.[0] ?? ""}\n`,
            };
          }
        }
      }
      return { stdout: "" };
    },
    hasTmux: () => true,
    tmuxExec: async (args) => {
      if (args[0] === "has-session" && args[1] === "-t") {
        const target = args[2]!;
        if (!liveTmuxSessions.has(target))
          throw new Error("can't find session");
        return { stdout: "" };
      }
      if (args[0] === "show-options") {
        return { stdout: "" };
      }
      return { stdout: "" };
    },
    findTmuxPaneForTty: async (tty) => tmuxByTty.get(tty) ?? null,
    findTmuxSessionsById: async (sessionId) =>
      tmuxBySessionId.get(sessionId) ?? [],
    isTmuxSessionMissingError: () => false,
    classifyTmuxLiveness: () => true,
    isRecognizedAgentComm: () => true,
    normalizeTty: (tty) => tty,
    terminalProgramOf: () => undefined,
    terminalProgramOnTty: async () => undefined,
    argvSessionId: (argv) => {
      const m = argv.match(/(?:--resume|--session-id)\s+([^\s]+)/);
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
    agentBinaryFor: (agentType) => agentType,
    isResumeInvocation: (_agentType, line) => line.includes("--resume"),
    hasCodexSessionFileOpen: (out, sessionId) => out.includes(sessionId),
    choosePreferredCodexCandidate: (candidates) => candidates[0] ?? null,
    findCursorCliChat: async () => null,
    pidsWithFileOpen: async () => [],
    isDaemonGuessForSubagent: () => false,
    findSessionJsonlPath: (sessionId) =>
      claudeFiles.has(sessionId)
        ? join(opts.dir, ".claude", "projects", "p", `${sessionId}.jsonl`)
        : null,
    readFileHeadLines: () => "",
    extractCwd: () => undefined,
    extractCodexCwd: () => null,
    cwdMatchCandidates: async () => ({ candidates: [], unclaimed: [] }),
    lsofCwds: async () => new Map(),
    sessionRegistryProcessAlive: () => true,
    hasManagedHeartbeat: () => false,
    ensureManagedHeartbeat: () => {},
    readConversationCache: () => conversationMap,
    registerManagedSession: async () => ({}),
    listManagedSessions: async () => [],
    isInWakeGrace: () => false,
    ownsCodexThread: () => false,
    processCache,
    ownership: {
      isSessionFileIndexReady: () => true,
      sessionFileIndexHome: () => opts.dir,
      sessionFileIndexGeneration: () => 1,
      getCodexRolloutPath: (sid) => codexRolloutIndex.get(sid),
      hasCodexRolloutPath: (sid) => codexRolloutIndex.has(sid),
      getSessionFileEntry: (sid) =>
        claudeFiles.has(sid)
          ? {
              path: join(opts.dir, ".claude", "projects", "p", `${sid}.jsonl`),
              agentType: "claude",
            }
          : undefined,
      ensureSessionFileIndex: async () => {},
      findSessionFile: (sid) =>
        claudeFiles.has(sid)
          ? {
              path: join(opts.dir, ".claude", "projects", "p", `${sid}.jsonl`),
              agentType: "claude",
            }
          : null,
      freshSessionObservation: async () => null,
      readCodexSessionMetaHead: (p) => p,
      readCodexSessionMetaHeadAsync: async (p) => p,
      extractCodexSessionMetadata: (head) => opts.rolloutMeta.get(head),
      classifyProcessOwnership: (meta): ProcessOwnershipState => {
        const subagent =
          meta?.source && typeof meta.source === "object"
            ? (meta.source as { subagent?: unknown }).subagent
            : undefined;
        if (subagent && typeof subagent === "object") {
          return (subagent as { thread_spawn?: unknown }).thread_spawn !==
            undefined
            ? "borrowed"
            : "unknown";
        }
        return meta?.parentThreadId ? "unknown" : "owned";
      },
      walkCodexRollouts: async () => opts.rollouts,
      createScanCancelledError: (message) => new Error(message),
      runBounded: async (items, _concurrency, fn) => {
        for (const item of items) await fn(item);
      },
    },
    teardown: {
      localAgentClientIds: ["claude", "codex"],
      validateTmuxTarget: (t) => /^[a-zA-Z0-9_.:-]+$/.test(t),
      getTmuxSessionOption: async () => null,
      killTmuxSessionAndTree: async (name) => {
        killedTmux.push(name);
        liveTmuxSessions.delete(name);
      },
      reapPidTree: async (pid) => {
        reapedPids.push(pid);
        return 1;
      },
      isPidAlive: () => false,
      detectSessionAgentType: () => "claude",
      buildReverseConversationCache: (cache) => {
        const rev: Record<string, string> = {};
        for (const [sid, convId] of Object.entries(cache)) rev[convId] = sid;
        return rev;
      },
      startedSessionTmuxFor: () => undefined,
      persistedAppServerCwdFor: () => undefined,
      claudeSdkCwdFor: () => undefined,
      forgetClaudeSdkSession: async () => {},
      teardownConversationBackendsLive: async (convId) => {
        liveTeardowns.push(convId);
        return {
          killedAppServer: false,
          killedTmux: false,
        };
      },
      forgetProcessExecutionConversation: () => {},
      markSessionCompletedAndStopStatus: () => {},
      sendStoppedAgentStatus: () => {},
      tmuxPaneCwd: async () => undefined,
      reapOrphanEngines: async () => {},
      clearSessionTrackingForKill: (sid) => {
        if (sid) clearedTracking.push(sid);
      },
      clearSessionRuntimeTracking: (sid) => {
        clearedRuntime.push(sid);
        processCache.delete(sid);
      },
      clearConversationResumeState: async (convId, sessionId) => {
        clearedDelivery.push({ convId, sessionId });
      },
      releaseSessionMadeWorktrees: async () => {},
      releaseSessionWorktree: async () => ({ action: "skipped" }),
      resumeSessionCache,
      paneFollowsFleetAccount: () => ({ matched: false, followsFleet: false }),
      planSessionTeardown: (ownership) => {
        const owned = ownership === "owned";
        return { reapPidTree: owned, killCachedResumeTmux: owned };
      },
    },
  };

  return {
    host,
    processCache,
    resumeSessionCache,
    reapedPids,
    killedTmux,
    clearedTracking,
    clearedRuntime,
    clearedDelivery,
    liveTeardowns,
    logs,
  };
}

describe("session teardown ownership and isolation", () => {
  it.effect(
    "killConversationBackends spares a borrowed parent process and pane, and spares unrelated sessions",
    () =>
      Effect.promise(async () => {
        const dir = mkdtempSync(join(tmpdir(), "teardown-borrowed-"));
        try {
          const parentSid = "11111111-1111-4111-8111-111111111111";
          const childSid = "22222222-2222-4222-8222-222222222222";
          const otherSid = "33333333-3333-4333-8333-333333333333";

          const parentRollout = join(dir, `rollout-${parentSid}.jsonl`);
          const childRollout = join(dir, `rollout-${childSid}.jsonl`);
          const otherRollout = join(dir, `rollout-${otherSid}.jsonl`);
          for (const file of [parentRollout, childRollout, otherRollout]) {
            writeFileSync(file, "{}\n");
          }

          const harness = createTeardownHarness({
            dir,
            rollouts: new Map([
              [parentSid, [parentRollout]],
              [childSid, [childRollout]],
              [otherSid, [otherRollout]],
            ]),
            rolloutMeta: new Map([
              [parentRollout, { id: parentSid }],
              [
                childRollout,
                {
                  id: childSid,
                  parentThreadId: parentSid,
                  source: {
                    subagent: { thread_spawn: { parent_thread_id: parentSid } },
                  },
                },
              ],
              [otherRollout, { id: otherSid }],
            ]),
            processBySession: new Map([
              [
                parentSid,
                {
                  pid: 1001,
                  tty: "/dev/ttys001",
                  command: `claude --resume ${parentSid}`,
                },
              ],
              [
                childSid,
                {
                  pid: 1001,
                  tty: "/dev/ttys001",
                  command: `claude --resume ${parentSid}`,
                },
              ],
              [
                otherSid,
                {
                  pid: 2002,
                  tty: "/dev/ttys002",
                  command: `claude --resume ${otherSid}`,
                },
              ],
            ]),
            tmuxByTty: new Map([
              ["/dev/ttys001", "cc-claude-parentconv00:0.0"],
              ["/dev/ttys002", "cc-claude-otherconv000:0.0"],
            ]),
            conversationMap: {
              [parentSid]: "conv_parentconv00",
              [childSid]: "conv_childconv000",
              [otherSid]: "conv_otherconv000",
            },
          });

          harness.processCache.set(childSid, {
            pid: 1001,
            tty: "/dev/ttys001",
            lastVerified: Date.now(),
            filledAt: Date.now(),
          });
          harness.processCache.set(otherSid, {
            pid: 2002,
            tty: "/dev/ttys002",
            lastVerified: Date.now(),
            filledAt: Date.now(),
          });
          harness.resumeSessionCache.set(childSid, "cc-claude-parentconv00");
          harness.resumeSessionCache.set(parentSid, "cc-claude-parentconv00");
          harness.resumeSessionCache.set(otherSid, "cc-claude-otherconv000");

          const service = await withSharedBus((bus) =>
            createSessionProcessService({ bus, host: harness.host }),
          );
          try {
            const outcome =
              await service.killConversationBackends("conv_childconv000");
            expect(outcome).toEqual({ result: "no_process" });
            expect(harness.reapedPids).toEqual([]);
            expect(harness.killedTmux).toEqual([]);
            expect(harness.resumeSessionCache.has(childSid)).toBe(false);
            expect(harness.resumeSessionCache.get(parentSid)).toBe(
              "cc-claude-parentconv00",
            );
            expect(harness.resumeSessionCache.get(otherSid)).toBe(
              "cc-claude-otherconv000",
            );
            expect(harness.processCache.has(childSid)).toBe(false);
            expect(harness.processCache.get(otherSid)?.pid).toBe(2002);
            expect(harness.clearedRuntime).toEqual([childSid]);
          } finally {
            await service.dispose();
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "killConversationBackends and stopLocalSessionBackends kill only the conversation's own process and panes",
    () =>
      Effect.promise(async () => {
        const dir = mkdtempSync(join(tmpdir(), "teardown-owned-"));
        try {
          const ownerSid = "44444444-4444-4444-8444-444444444444";
          const bystanderSid = "55555555-5555-4555-8555-555555555555";
          const ownerFile = join(
            dir,
            ".claude",
            "projects",
            "p",
            `${ownerSid}.jsonl`,
          );
          const bystanderFile = join(
            dir,
            ".claude",
            "projects",
            "p",
            `${bystanderSid}.jsonl`,
          );
          mkdirSync(join(dir, ".claude", "projects", "p"), { recursive: true });
          writeFileSync(ownerFile, "{}\n");
          writeFileSync(bystanderFile, "{}\n");

          const liveTmuxSessions = new Set([
            "cc-claude-ownerconv000",
            "cc-codex-ownerconv000",
            "cc-claude-bystander000",
          ]);

          const harness = createTeardownHarness({
            dir,
            rollouts: new Map(),
            rolloutMeta: new Map(),
            processBySession: new Map([
              [
                ownerSid,
                {
                  pid: 3001,
                  tty: "/dev/ttys003",
                  command: `claude --resume ${ownerSid}`,
                },
              ],
              [
                bystanderSid,
                {
                  pid: 4001,
                  tty: "/dev/ttys004",
                  command: `claude --resume ${bystanderSid}`,
                },
              ],
            ]),
            tmuxByTty: new Map([
              ["/dev/ttys003", "cc-claude-ownerconv000:0.0"],
              ["/dev/ttys004", "cc-claude-bystander000:0.0"],
            ]),
            tmuxBySessionId: new Map([
              [ownerSid, ["cc-claude-owner-extra"]],
              [bystanderSid, ["cc-claude-bystander-extra"]],
            ]),
            liveTmuxSessions,
            conversationMap: {
              [ownerSid]: "conv_ownerconv000",
              [bystanderSid]: "conv_bystander000",
            },
            claudeSessionFiles: new Set([ownerSid, bystanderSid]),
          });

          harness.processCache.set(ownerSid, {
            pid: 3001,
            tty: "/dev/ttys003",
            tmuxTarget: "cc-claude-ownerconv000:0.0",
            lastVerified: Date.now(),
            filledAt: Date.now(),
          });
          harness.processCache.set(bystanderSid, {
            pid: 4001,
            tty: "/dev/ttys004",
            tmuxTarget: "cc-claude-bystander000:0.0",
            lastVerified: Date.now(),
            filledAt: Date.now(),
          });
          harness.resumeSessionCache.set(ownerSid, "cc-claude-owner-cached");
          harness.resumeSessionCache.set(
            bystanderSid,
            "cc-claude-bystander-cached",
          );

          const service = await withSharedBus((bus) =>
            createSessionProcessService({ bus, host: harness.host }),
          );
          try {
            const outcome =
              await service.killConversationBackends("conv_ownerconv000");
            expect(outcome).toEqual({ result: "killed_tmux" });
            expect(harness.reapedPids).toEqual([3001]);
            expect(harness.killedTmux).toEqual([
              "cc-claude-ownerconv000",
              "cc-claude-owner-cached",
              "cc-claude-owner-extra",
              "cc-codex-ownerconv000",
            ]);
            expect(harness.killedTmux).not.toContain("cc-claude-bystander000");
            expect(harness.killedTmux).not.toContain(
              "cc-claude-bystander-cached",
            );
            expect(harness.killedTmux).not.toContain(
              "cc-claude-bystander-extra",
            );
            expect(harness.processCache.get(bystanderSid)?.pid).toBe(4001);
            expect(harness.resumeSessionCache.get(bystanderSid)).toBe(
              "cc-claude-bystander-cached",
            );

            harness.reapedPids.length = 0;
            harness.killedTmux.length = 0;
            harness.processCache.set(ownerSid, {
              pid: 3001,
              tty: "/dev/ttys003",
              tmuxTarget: "cc-claude-ownerconv000:0.0",
              lastVerified: Date.now(),
              filledAt: Date.now(),
            });
            await service.stopLocalSessionBackends(
              "conv_ownerconv000",
              ownerSid,
            );
            expect(harness.reapedPids).toEqual([3001]);
            expect(harness.killedTmux).toEqual([
              "cc-claude-ownerconv000",
              "cc-claude-owner-extra",
            ]);
            expect(harness.reapedPids).not.toContain(4001);
            expect(harness.resumeSessionCache.get(bystanderSid)).toBe(
              "cc-claude-bystander-cached",
            );
          } finally {
            await service.dispose();
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "unknown ownership fails closed on both reap and cached tmux kill",
    () =>
      Effect.promise(async () => {
        const dir = mkdtempSync(join(tmpdir(), "teardown-unknown-"));
        try {
          const unknownSid = "66666666-6666-4666-8666-666666666666";
          const harness = createTeardownHarness({
            dir,
            rollouts: new Map(),
            rolloutMeta: new Map(),
            processBySession: new Map([
              [
                unknownSid,
                {
                  pid: 5001,
                  tty: "/dev/ttys005",
                  command: `codex --resume ${unknownSid}`,
                },
              ],
            ]),
            tmuxByTty: new Map([["/dev/ttys005", "cc-codex-parent:0.0"]]),
            conversationMap: { [unknownSid]: "conv_unknown0000" },
          });
          harness.processCache.set(unknownSid, {
            pid: 5001,
            tty: "/dev/ttys005",
            lastVerified: Date.now(),
            filledAt: Date.now(),
          });
          harness.resumeSessionCache.set(unknownSid, "cc-codex-parent");

          const service = await withSharedBus((bus) =>
            createSessionProcessService({ bus, host: harness.host }),
          );
          try {
            const killOutcome =
              await service.killConversationBackends("conv_unknown0000");
            expect(killOutcome).toEqual({ result: "no_process" });
            harness.processCache.set(unknownSid, {
              pid: 5001,
              tty: "/dev/ttys005",
              lastVerified: Date.now(),
              filledAt: Date.now(),
            });
            await service.stopLocalSessionBackends(
              "conv_unknown0000",
              unknownSid,
            );
            expect(harness.reapedPids).toEqual([]);
            expect(harness.killedTmux).toEqual([]);
          } finally {
            await service.dispose();
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "SupervisorBus processes teardown, stop_local, and kill_panes requests and replies with correlation",
    () =>
      Effect.gen(function* () {
        const dir = mkdtempSync(join(tmpdir(), "teardown-bus-"));
        try {
          const borrowedSid = "77777777-7777-4777-8777-777777777777";
          const rollout = join(dir, `rollout-${borrowedSid}.jsonl`);
          writeFileSync(rollout, "{}\n");
          const harness = createTeardownHarness({
            dir,
            rollouts: new Map([[borrowedSid, [rollout]]]),
            rolloutMeta: new Map([
              [
                rollout,
                {
                  id: borrowedSid,
                  source: {
                    subagent: { thread_spawn: { parent_thread_id: "parent" } },
                  },
                },
              ],
            ]),
            processBySession: new Map([
              [
                borrowedSid,
                { pid: 6001, tty: "/dev/ttys006", command: "codex" },
              ],
            ]),
            tmuxByTty: new Map([["/dev/ttys006", "cc-codex-parent00:0.0"]]),
            conversationMap: { [borrowedSid]: "conv_borrowed000" },
          });
          harness.resumeSessionCache.set(borrowedSid, "cc-codex-parent00");

          const layer = sessionProcessServiceLayer(
            { host: harness.host },
            SupervisorBus.layer,
          );
          yield* Effect.gen(function* () {
            const bus = yield* SupervisorBus;
            const teardownRes = yield* bus.request(
              {
                kind: "session.process.teardown",
                request_id: "req-td-1",
                conversation_id: "conv_borrowed000",
                session_id_hint: borrowedSid,
              },
              "session.process.teardown.result",
              (r) => r.request_id === "req-td-1",
            );
            expect(teardownRes.result).toBe("no_process");
            expect(harness.reapedPids).toEqual([]);
            expect(harness.killedTmux).toEqual([]);

            const panesRes = yield* bus.request(
              {
                kind: "session.process.kill_panes",
                request_id: "req-kp-1",
                conversation_id: "conv_borrowed000",
                session_id_hint: borrowedSid,
                context: "TEST",
              },
              "session.process.kill_panes.result",
              (r) => r.request_id === "req-kp-1",
            );
            expect(panesRes.killed).toBe(0);

            yield* bus.request(
              {
                kind: "session.process.stop_local",
                request_id: "req-sl-1",
                conversation_id: "conv_borrowed000",
                session_id: borrowedSid,
              },
              "session.process.stop_local.result",
              (r) => r.request_id === "req-sl-1",
            );
            expect(harness.reapedPids).toEqual([]);
            expect(harness.killedTmux).toEqual([]);
          }).pipe(Effect.provide(layer));
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }),
  );
});
