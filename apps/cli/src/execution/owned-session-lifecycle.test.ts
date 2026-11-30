import { expect, test } from "bun:test";
import { handleSessionInputCommand } from "../daemon-commands/session-input.js";
import type { CommandOutcome } from "../daemon-commands/dependencies.js";
import { pollUntil } from "../test-helpers/pollUntil.js";
import { strictStub } from "../test-helpers/strictStub.js";
import { claudeFixture } from "./claude-owned-fixture.js";

const testTimeoutMs = 20_000;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function deliver(
  f: ReturnType<typeof claudeFixture>,
  runtime: ReturnType<ReturnType<typeof claudeFixture>["launch"]>["runtime"],
  id: number,
  text: string,
) {
  f.enqueue(id, text);
  await runtime.processWorkUpdate([f.item(id)]);
  await pollUntil(
    () =>
      f.settlements.some(
        (settle) =>
          settle.delivery_id === `delivery-${id}` &&
          settle.outcome === "applied",
      ),
    `delivery-${id} settles as applied`,
    { ms: 15_000, progress: () => f.events.length },
  );
}

function escapeDeps(
  runtime: ReturnType<ReturnType<typeof claudeFixture>["launch"]>["runtime"],
  logs: string[],
  released: string[] = [],
) {
  return {
    ...strictStub<Parameters<typeof handleSessionInputCommand>[0]>(
      "escapeDeps",
    ),
    interruptOwnedSession: (
      conversationId: string,
      request: Parameters<typeof runtime.interruptConversation>[1],
    ) => runtime.interruptConversation(conversationId, request),
    latestInjectionTsFor: () => null,
    log: (message: string) => logs.push(message),
    logConvexFailure: () => {},
    syncServiceRef: {
      releaseQueued: async (id: string) => {
        released.push(id);
      },
    },
  } as unknown as Parameters<typeof handleSessionInputCommand>[0];
}

test(
  "killing an owned session ends the process and does not respawn while omitted from work",
  async () => {
    const f = claudeFixture();
    try {
      const { runtime } = f.launch("boot");
      await runtime.start();
      await deliver(f, runtime, 1, "before kill");
      const [started] = f.launches();
      expect(started).toBeDefined();

      runtime.forgetConversation(f.conversationId);
      await runtime.processWorkUpdate([]);
      await pollUntil(() => !alive(started!.pid), "killed owned process exits");

      await runtime.processWorkUpdate([]);
      await runtime.processWorkUpdate([]);
      expect(f.launches()).toHaveLength(1);
    } finally {
      await f.dispose();
    }
  },
  testTimeoutMs,
);

test(
  "Escape interrupts the named active turn and refuses stale, null-turn, and post-restart Escapes without legacy fallthrough",
  async () => {
    const f = claudeFixture();
    try {
      const first = f.launch("boot");
      await first.runtime.start();

      f.enqueue(1, "ask:wait for interrupt");
      await first.runtime.processWorkUpdate([f.item(1)]);
      await pollUntil(
        () => f.events.some((event) => event.kind === "turn.started"),
        "first turn opens",
        { ms: 15_000 },
      );
      const firstTurn = f.events.find(
        (event) => event.kind === "turn.started",
      )!.turn!;

      const logs: string[] = [];
      const released: string[] = [];
      const deps = escapeDeps(first.runtime, logs, released);

      const nullTurnOutcome: CommandOutcome = {};
      await handleSessionInputCommand(
        deps,
        nullTurnOutcome,
        "escape",
        JSON.stringify({
          conversation_id: f.conversationId,
          run: 1,
          fencing_token: "lease-1",
          turn: null,
          pressed_at: Date.now(),
          release_queued: true,
        }),
      );
      expect(nullTurnOutcome.result).toBe("escape_no_active_turn");
      expect(f.interrupts()).toHaveLength(0);
      expect(released).toEqual([f.conversationId]);

      const wrongFenceOutcome: CommandOutcome = {};
      await handleSessionInputCommand(
        deps,
        wrongFenceOutcome,
        "escape",
        JSON.stringify({
          conversation_id: f.conversationId,
          run: 1,
          fencing_token: "lease-stale",
          turn: firstTurn,
          pressed_at: Date.now(),
        }),
      );
      expect(wrongFenceOutcome.result).toBe("escape_no_active_turn");
      expect(f.interrupts()).toHaveLength(0);

      const firstOutcome: CommandOutcome = {};
      await handleSessionInputCommand(
        deps,
        firstOutcome,
        "escape",
        JSON.stringify({
          conversation_id: f.conversationId,
          run: 1,
          fencing_token: "lease-1",
          turn: firstTurn,
          pressed_at: Date.now(),
        }),
      );
      expect(firstOutcome.result).toBe("escape_interrupted");
      expect(firstOutcome.error).toBeUndefined();
      await pollUntil(
        () =>
          f.events.some(
            (event) => event.kind === "turn.ended" && event.turn === firstTurn,
          ),
        "interrupted turn ends",
        { ms: 15_000 },
      );
      expect(f.interrupts()).toHaveLength(1);

      await first.runtime.stop();

      const stoppedReleased: string[] = [];
      const stoppedOutcome: CommandOutcome = {};
      await handleSessionInputCommand(
        escapeDeps(first.runtime, logs, stoppedReleased),
        stoppedOutcome,
        "escape",
        JSON.stringify({
          conversation_id: f.conversationId,
          run: 1,
          fencing_token: "lease-1",
          turn: firstTurn,
          pressed_at: Date.now(),
          release_queued: true,
        }),
      );
      expect(stoppedOutcome.result).toBe("escape_no_active_turn");
      expect(stoppedOutcome.error).toBeUndefined();
      expect(stoppedReleased).toEqual([f.conversationId]);

      f.restartBoot("restarted-boot");
      const second = f.launch("restarted-boot");
      await second.runtime.start();
      await pollUntil(() => f.launches().length === 2, "restarted pilot opens");

      f.enqueue(2, "ask:post-restart turn");
      await second.runtime.processWorkUpdate([f.item(2)]);
      await pollUntil(
        () =>
          f.events.filter((event) => event.kind === "turn.started").length ===
          2,
        "second turn opens after restart",
        { ms: 15_000 },
      );
      const secondTurn = f.events.filter(
        (event) => event.kind === "turn.started",
      )[1]!.turn!;
      expect(secondTurn).not.toBe(firstTurn);

      const preRestartOutcome: CommandOutcome = {};
      await handleSessionInputCommand(
        escapeDeps(second.runtime, logs),
        preRestartOutcome,
        "escape",
        JSON.stringify({
          conversation_id: f.conversationId,
          run: 1,
          fencing_token: "lease-1",
          turn: firstTurn,
          pressed_at: Date.now(),
        }),
      );
      expect(preRestartOutcome.result).toBe("escape_no_active_turn");
      expect(f.interrupts()).toHaveLength(1);
    } finally {
      await f.dispose();
    }
  },
  testTimeoutMs,
);

test(
  "gentle resume leaves a live owned session running while explicit restart gracefully reopens from checkpoint",
  async () => {
    const f = claudeFixture();
    try {
      const { runtime } = f.launch("boot");
      await runtime.start();
      await deliver(f, runtime, 1, "before live restart");
      const [started] = f.launches();
      const sessionId = f.binding()!.runtimeId;

      await runtime.processWorkUpdate([{ ...f.item(1), resumeGeneration: 1 }]);
      expect(f.launches()).toHaveLength(1);
      expect(alive(started!.pid)).toBe(true);

      await runtime.processWorkUpdate([
        { ...f.item(1), resumeGeneration: 1, restartGeneration: 1 },
      ]);
      await pollUntil(
        () => f.launches().length === 2,
        "live owned session reopens from checkpoint",
        { ms: 15_000 },
      );
      await pollUntil(
        () => !alive(started!.pid),
        "prior owned process exits on live restart",
      );
      expect(f.launches()[1]).toMatchObject({ mode: "resume", sessionId });

      await deliver(f, runtime, 2, "after live restart");
      expect(f.writes().map((write) => write.message.content)).toEqual([
        "before live restart",
        "after live restart",
      ]);
    } finally {
      await f.dispose();
    }
  },
  testTimeoutMs,
);

test("reopenSpec floors turn ids on StartSpec reopens when no resume checkpoint exists", async () => {
  const { reopenSpec } = await import("./driver.js");
  const spec = reopenSpec(
    { checkpoint: "", resume: false, options: {} },
    {
      session: "conv-start-reopen",
      run: 1,
      afterSeq: 12,
      cwd: "/tmp",
      fencing_token: "fence-1",
    },
    [],
  );
  expect("checkpoint" in spec).toBe(false);
  expect(spec.turnFloor).toBe(12);
});

test("coordinator stops without quarantining when publishReady returns conversation-stopped", async () => {
  const { ExecutionCoordinator } = await import("./coordinator.js");
  const { InMemoryExecutionOperationJournal } =
    await import("./local-journal.js");
  const { ExecutionCoordinatorError } = await import("./types.js");
  const { FENCED_EXECUTION_PROTOCOL_VERSION, FENCED_RUNTIME_CAPABILITIES } =
    await import("@codecast/agent-clients/executionBinding");

  const stopped: string[] = [];
  const quarantined: string[] = [];
  const ambiguous: string[] = [];
  const journal = new InMemoryExecutionOperationJournal();
  const coordinator = new ExecutionCoordinator({
    journal,
    drivers: [
      {
        id: "test-codex-app-server",
        transport: "app-server",
        supportedAgents: new Set(["codex"]),
        capabilities: [...FENCED_RUNTIME_CAPABILITIES],
        start: async () => ({
          state: "started",
          handle: {
            runtimeId: "thr_stopped_during_start",
            handle: "thr_stopped_during_start",
            actualAgent: "codex",
            transport: "app-server",
            capabilities: [...FENCED_RUNTIME_CAPABILITIES],
          },
        }),
        adopt: async () => ({ state: "missing" }),
        deliver: async () => ({ state: "delivered" }),
        stop: async (binding) => {
          stopped.push(binding.runtimeId);
        },
        quarantine: async (binding) => {
          quarantined.push(binding.runtimeId);
        },
      },
    ],
    controlPlane: {
      ...strictStub<
        ConstructorParameters<typeof ExecutionCoordinator>[0]["controlPlane"]
      >("controlPlane"),
      claimStart: async (req) => ({
        state: "claimed",
        operationId: req.proposedOperationId,
        recovery: { state: "fresh" },
      }),
      publishReady: async () => ({
        accepted: false,
        reason: "conversation-stopped",
      }),
      publishStartAmbiguous: async (input) => {
        ambiguous.push(input.operationId);
      },
    },
  });

  const request = {
    target: {
      conversationId: "conv-kill-mid-start",
      epoch: 1,
      requestedAgent: "codex" as const,
      transport: "app-server" as const,
      projectPath: "/tmp",
    },
    configuration: { revision: 1 },
    ownerDeviceId: "dev-1",
    daemonBootId: "boot-1",
    requiredCapabilities: [...FENCED_RUNTIME_CAPABILITIES],
    protocolVersion: FENCED_EXECUTION_PROTOCOL_VERSION,
    trigger: "start-session" as const,
  };

  let caught: unknown;
  try {
    await coordinator.ensureBinding(request);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ExecutionCoordinatorError);
  expect((caught as InstanceType<typeof ExecutionCoordinatorError>).code).toBe(
    "CONVERSATION_STOPPED",
  );
  expect(stopped).toEqual(["thr_stopped_during_start"]);
  expect(quarantined).toEqual([]);
  expect(ambiguous).toEqual([]);
  expect(journal.get("conv-kill-mid-start", 1)?.phase).toBe("stopped");
});

test("runtime-rail skips a stopped non-owned fenced item and still processes remaining items", async () => {
  const { DaemonExecutionRuntime } = await import("./runtime-rail.js");
  const { InMemoryExecutionOperationJournal } =
    await import("./local-journal.js");
  const { FENCED_EXECUTION_PROTOCOL_VERSION, FENCED_RUNTIME_CAPABILITIES } =
    await import("@codecast/agent-clients/executionBinding");

  const started: string[] = [];
  const runtime = new DaemonExecutionRuntime({
    ownerDeviceId: "dev-1",
    daemonBootId: "boot-1",
    journal: new InMemoryExecutionOperationJournal(),
    drivers: [
      {
        id: "test-codex-legacy-fenced",
        transport: "app-server",
        supportedAgents: new Set(["codex"]),
        capabilities: [...FENCED_RUNTIME_CAPABILITIES],
        start: async (req) => {
          started.push(req.target.conversationId);
          return {
            state: "started",
            handle: {
              runtimeId: `rt-${req.target.conversationId}`,
              handle: `rt-${req.target.conversationId}`,
              actualAgent: "codex",
              transport: "app-server",
              capabilities: [...FENCED_RUNTIME_CAPABILITIES],
            },
          };
        },
        adopt: async () => ({ state: "missing" }),
        deliver: async () => ({ state: "delivered" }),
        stop: async () => {},
        quarantine: async () => {},
      },
    ],
    transport: {
      executionControlQuery: async () => [],
      executionControlMutation: async (name, args) => {
        if (name === "claimExecutionStart") {
          if (args.conversation_id === "conv-stopped-first") {
            return {
              state: "rejected",
              failure: {
                code: "EXECUTION_CONVERSATION_STOPPED",
                message: "conversation execution is stopped",
              },
            };
          }
          return {
            state: "claimed",
            operationId: args.proposed_operation_id,
            recovery: { state: "fresh" },
          };
        }
        if (name === "publishReadyBinding") {
          return { accepted: true };
        }
        if (name === "claimNextDelivery") {
          return { state: "empty" };
        }
        return {};
      },
    },
  });

  const makeItem = (conversationId: string) => ({
    conversationId,
    currentEpoch: 1,
    bindings: [
      {
        state: "requested",
        daemonBootMatch: true,
        request: {
          target: {
            conversationId,
            epoch: 1,
            requestedAgent: "codex",
            transport: "app-server",
            projectPath: "/tmp",
          },
          configuration: { revision: 1 },
          ownerDeviceId: "dev-1",
          daemonBootId: "boot-1",
          requiredCapabilities: [...FENCED_RUNTIME_CAPABILITIES],
          protocolVersion: FENCED_EXECUTION_PROTOCOL_VERSION,
          trigger: "start-session",
        },
      },
    ],
  });

  await runtime.processWorkUpdate([
    makeItem("conv-stopped-first"),
    makeItem("conv-active-second"),
  ]);
  expect(started).toEqual(["conv-active-second"]);
});
