import { describe, expect, test } from "bun:test";
import {
  FENCED_RUNTIME_CAPABILITIES,
  parseStartedDeliveryPermit,
  type ReadyBinding,
  type RuntimeTransport,
} from "@codecast/agent-clients/executionBinding";
import { type AgentClientId } from "@codecast/agent-clients/agentClients";
import type {
  ClaimStartRequest,
  ExecutionControlPlane,
  StartClaimResult,
} from "./controlPlane.js";
import { CrashLoopHoldCoordinator } from "./crash-loop-hold-coordinator.js";
import { isTerminalOwnedFailure } from "./codex-pilot-settings.js";
import { processExecutionItems } from "./fenced-handoff.js";
import { STEER_BATON_CAPABILITY } from "@codecast/edge-contract";
import type { ExecutionWorkItem } from "./work-feed-parser.js";
import type { RuntimeDriver } from "./driver.js";
import { InMemoryExecutionOperationJournal } from "./local-journal.js";
import type {
  DriverDeliveryResult,
  EnsureBindingRequest,
  RuntimeAdoptionResult,
  RuntimeDeliveryRequest,
  RuntimeHandle,
  RuntimeStartRequest,
  RuntimeStartResult,
} from "./types.js";
import { ExecutionCoordinatorError } from "./types.js";

class FakeControlPlane implements ExecutionControlPlane {
  claimCalls: ClaimStartRequest[] = [];
  readyPublications: ReadyBinding[] = [];
  ambiguousStarts: unknown[] = [];
  deliveredAttempts: string[] = [];
  failedAttempts: string[] = [];
  ambiguousAttempts: string[] = [];
  acceptReady = true;
  claimResult?: StartClaimResult;

  async claimStart(request: ClaimStartRequest): Promise<StartClaimResult> {
    this.claimCalls.push(request);
    return (
      this.claimResult ?? {
        state: "claimed",
        operationId: request.proposedOperationId,
        recovery: { state: "fresh" },
      }
    );
  }

  async publishReady(binding: ReadyBinding): Promise<{ accepted: boolean }> {
    this.readyPublications.push(binding);
    return { accepted: this.acceptReady };
  }

  async publishStartFailedBeforeEffect(): Promise<void> {}

  async publishStartAmbiguous(input: unknown): Promise<void> {
    this.ambiguousStarts.push(input);
  }

  async completeDelivery(
    input: Parameters<ExecutionControlPlane["completeDelivery"]>[0],
  ): Promise<void> {
    this.deliveredAttempts.push(input.permit.attemptId);
  }

  async failDeliveryBeforeEffect(
    input: Parameters<ExecutionControlPlane["failDeliveryBeforeEffect"]>[0],
  ): Promise<void> {
    this.failedAttempts.push(input.permit.attemptId);
  }

  async markDeliveryAmbiguous(
    input: Parameters<ExecutionControlPlane["markDeliveryAmbiguous"]>[0],
  ): Promise<void> {
    this.ambiguousAttempts.push(input.permit.attemptId);
  }
}

class FakeDriver implements RuntimeDriver {
  readonly id: string;
  readonly supportedAgents: ReadonlySet<AgentClientId>;
  readonly capabilities = [...FENCED_RUNTIME_CAPABILITIES];
  startCalls = 0;
  startOperationIds: string[] = [];
  adoptCalls = 0;
  deliverCalls = 0;
  quarantineCalls: Array<{ binding: ReadyBinding; reason: string }> = [];
  stopCalls = 0;
  startImpl: (_request: RuntimeStartRequest) => Promise<RuntimeStartResult>;
  adoptImpl: () => Promise<RuntimeAdoptionResult> = async () => ({
    state: "missing",
  });
  deliverImpl: (
    _request: RuntimeDeliveryRequest,
  ) => Promise<DriverDeliveryResult> = async () => ({ state: "delivered" });

  constructor(
    readonly transport: RuntimeTransport,
    agents: readonly AgentClientId[],
    startImpl?: (_request: RuntimeStartRequest) => Promise<RuntimeStartResult>,
  ) {
    this.id = `fake-${agents.join("-")}-${transport}`;
    this.supportedAgents = new Set(agents);
    this.startImpl =
      startImpl ??
      (async () => ({
        state: "started",
        handle: this.handle(agents[0]),
      }));
  }

  handle(agent = [...this.supportedAgents][0]): RuntimeHandle {
    return {
      runtimeId: `runtime-${agent}`,
      handle: `handle-${agent}`,
      actualAgent: agent,
      transport: this.transport,
      capabilities: [...FENCED_RUNTIME_CAPABILITIES],
    };
  }

  async start(request: RuntimeStartRequest): Promise<RuntimeStartResult> {
    this.startCalls++;
    this.startOperationIds.push(request.operationId);
    return this.startImpl(request);
  }

  async adopt(): Promise<RuntimeAdoptionResult> {
    this.adoptCalls++;
    return this.adoptImpl();
  }

  async deliver(
    request: RuntimeDeliveryRequest,
  ): Promise<DriverDeliveryResult> {
    this.deliverCalls++;
    return this.deliverImpl(request);
  }

  async stop(): Promise<void> {
    this.stopCalls++;
  }

  async quarantine(binding: ReadyBinding, reason: string): Promise<void> {
    this.quarantineCalls.push({ binding, reason });
  }
}

function bindingRequest(
  trigger: EnsureBindingRequest["trigger"],
  overrides: Partial<EnsureBindingRequest["target"]> = {},
): EnsureBindingRequest {
  return {
    target: {
      conversationId: "conversation-1",
      epoch: 1,
      requestedAgent: "codex",
      transport: "app-server",
      projectPath: "/tmp/codecast-project",
      ...overrides,
    },
    configuration: { revision: 1, model: "gpt-5" },
    ownerDeviceId: "device-1",
    daemonBootId: "boot-1",
    requiredCapabilities: [...FENCED_RUNTIME_CAPABILITIES],
    protocolVersion: 1,
    trigger,
  };
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function world(mode: "before-effect" | "ambiguous" = "before-effect") {
  let clock = 1_000_000;
  let fail = true;
  let epoch = 1;
  const driver = new FakeDriver("app-server", ["codex"]);
  driver.startImpl = async () =>
    fail && mode === "ambiguous"
      ? {
          state: "ambiguous" as const,
          failure: {
            code: "AGENT_EXITED",
            message: "agent exited during start",
          },
        }
      : fail
        ? {
            state: "failed-before-effect" as const,
            failure: {
              code: "AGENT_EXITED",
              message: "agent exited before its first turn",
              retryable: true,
            },
          }
        : { state: "started" as const, handle: driver.handle("codex") };
  const controlPlane = new FakeControlPlane();
  const execution = new CrashLoopHoldCoordinator({
    controlPlane,
    drivers: [driver],
    journal: new InMemoryExecutionOperationJournal(),
    operationIdFactory: () => "operation-1",
    now: () => clock,
  });
  const request = bindingRequest("delivery");
  const attempt = async () => {
    try {
      await execution.ensureBinding(
        mode === "ambiguous"
          ? bindingRequest("delivery", { epoch: epoch++ })
          : request,
      );
      return "ready";
    } catch (error) {
      return (error as { code: string }).code;
    }
  };
  return {
    driver,
    controlPlane,
    execution,
    request,
    attempt,
    advance: (ms: number) => {
      clock += ms;
    },
    succeed: () => {
      fail = false;
    },
  };
}

describe("the daemon crash-loop start hold", () => {
  test("ten quick start failures in ten minutes burn six starts and hold the rest", async () => {
    const w = world();
    const codes: string[] = [];
    for (let i = 0; i < 10; i++) {
      codes.push(await w.attempt());
      w.advance(MINUTE);
    }
    expect(w.driver.startCalls).toBe(6);
    expect(codes.slice(0, 6)).toEqual(
      Array(6).fill("START_FAILED_BEFORE_EFFECT"),
    );
    expect(codes.slice(6)).toEqual(Array(4).fill("START_HELD"));
    expect(w.execution.startHold("conversation-1")?.held_until).toBeDefined();
  });

  test("the hold backs off 30 minutes, 2 hours, 8 hours, then stops", async () => {
    const w = world();
    for (let i = 0; i < 6; i++) await w.attempt();
    const releases: number[] = [];
    for (const wait of [30 * MINUTE, 2 * HOUR, 8 * HOUR]) {
      w.advance(wait - 1);
      expect(await w.attempt()).toBe("START_HELD");
      w.advance(1);
      const before = w.driver.startCalls;
      expect(await w.attempt()).toBe("START_FAILED_BEFORE_EFFECT");
      releases.push(w.driver.startCalls - before);
    }
    expect(releases).toEqual([1, 1, 1]);
    expect(w.execution.startHold("conversation-1")?.stopped).toBe(true);
    w.advance(48 * HOUR);
    expect(await w.attempt()).toBe("START_HELD");
    expect(w.driver.startCalls).toBe(9);
    w.execution.clearStartHold("conversation-1");
    w.succeed();
    expect(await w.attempt()).toBe("ready");
  });

  test("isolated failures slower than the window never hold", async () => {
    const w = world();
    for (let i = 0; i < 20; i++) {
      expect(await w.attempt()).toBe("START_FAILED_BEFORE_EFFECT");
      w.advance(2 * MINUTE + 1);
    }
    expect(w.driver.startCalls).toBe(20);
    expect(w.execution.startHold("conversation-1")?.level ?? 0).toBe(0);
  });

  test("a delivered turn clears the failure streak", async () => {
    const w = world();
    for (let i = 0; i < 5; i++) await w.attempt();
    expect(w.execution.startHold("conversation-1")?.failures).toHaveLength(5);
    w.succeed();
    expect(await w.attempt()).toBe("ready");
    const permit = parseStartedDeliveryPermit({
      state: "delivery-started",
      messageId: "message-1",
      deliveryId: "delivery-1",
      conversationSequence: "1",
      attemptId: "attempt-1",
      conversationId: "conversation-1",
      executionEpoch: 1,
      configurationRevision: 1,
      ownerDeviceId: "device-1",
      daemonBootId: "boot-1",
      runtimeId: "runtime-codex",
    });
    const outcome = await w.execution.deliver({
      binding: w.request,
      permit,
      delivery: {
        messageId: "message-1",
        deliveryId: "delivery-1",
        conversationSequence: "1",
        input: [{ type: "text" as const, text: "hello" }],
      },
    });
    expect(outcome.state).toBe("delivered");
    expect(w.execution.startHold("conversation-1")).toBeUndefined();
  });

  test("starts that end ambiguous count toward the hold", async () => {
    const w = world("ambiguous");
    const codes: string[] = [];
    for (let i = 0; i < 8; i++) {
      codes.push(await w.attempt());
      w.advance(MINUTE);
    }
    expect(codes.slice(0, 6)).toEqual(Array(6).fill("START_AMBIGUOUS"));
    expect(codes.slice(6)).toEqual(Array(2).fill("START_HELD"));
    expect(w.driver.startCalls).toBe(6);
  });

  test("the server admitting the conversation again clears a local hold, and keeps a shorter streak", async () => {
    const w = world();
    for (let i = 0; i < 5; i++) await w.attempt();
    w.execution.admitFromServer("conversation-1");
    expect(w.execution.startHold("conversation-1")?.failures).toHaveLength(5);
    await w.attempt();
    expect(await w.attempt()).toBe("START_HELD");
    w.execution.admitFromServer("conversation-1");
    expect(w.execution.startHold("conversation-1")).toBeUndefined();
    const before = w.driver.startCalls;
    expect(await w.attempt()).toBe("START_FAILED_BEFORE_EFFECT");
    expect(w.driver.startCalls).toBe(before + 1);
  });

  test("holds for conversations that left the work feed are dropped", async () => {
    const w = world();
    for (let i = 0; i < 6; i++) await w.attempt();
    w.execution.retainStartHolds(new Set(["conversation-1"]));
    expect(w.execution.startHold("conversation-1")).toBeDefined();
    w.execution.retainStartHolds(new Set());
    expect(w.execution.startHold("conversation-1")).toBeUndefined();
  });

  test("a held start is not a terminal owned failure and does not escape the work loop", async () => {
    const held = new ExecutionCoordinatorError("START_HELD", "held", {
      code: "CRASH_LOOP_HOLD",
      message: "held",
      retryable: false,
    });
    expect(isTerminalOwnedFailure(held)).toBe(false);
    const owned = {
      conversationId: "owned",
      bindings: [
        { request: { requiredCapabilities: [STEER_BATON_CAPABILITY] } },
      ],
    } as unknown as ExecutionWorkItem;
    const plain = {
      conversationId: "plain",
      bindings: [{ request: { requiredCapabilities: [] } }],
    } as unknown as ExecutionWorkItem;
    const reported: string[] = [];
    await processExecutionItems(
      [owned, plain],
      async () => {
        throw held;
      },
      async (item) => {
        reported.push(item.conversationId);
      },
      () => false,
    );
    expect(reported).toEqual([]);
  });
});
