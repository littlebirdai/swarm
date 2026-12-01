import { expect, test } from "bun:test";
import { it } from "@codecast/effect-kit/effect/testing";
import * as Effect from "effect/Effect";
import {
  DEFAULT_RUNNER_LIMITS,
  initialRunnerExecution,
  resolveRunnerLimits,
  RUNNER_EXECUTION_EVENT_TYPES,
  RUNNER_EXECUTION_PHASES,
  RUNNER_LIMIT_CEILINGS,
  transitionRunnerExecution,
  type RunnerExecutionEvent,
  type RunnerExecutionEventType,
  type RunnerExecutionPhase,
} from "../src/effect";

const EVENTS: Record<RunnerExecutionEventType, RunnerExecutionEvent> = {
  start: { type: "start" },
  entered_handler: { type: "entered_handler" },
  outbound_request: { type: "outbound_request" },
  output_chunk: { type: "output_chunk", bytes: 10 },
  complete: { type: "complete" },
  timeout: { type: "timeout" },
  memory_limit: { type: "memory_limit", bytes: 1 },
  capability_denied: { type: "capability_denied", capability: "read:tasks" },
  fail: { type: "fail", reason: "boom" },
  cancel: { type: "cancel" },
};

const I = null;
type Row = Record<RunnerExecutionEventType, RunnerExecutionPhase | null>;
const TERMINAL_ROW: Row = {
  start: I,
  entered_handler: I,
  outbound_request: I,
  output_chunk: I,
  complete: I,
  timeout: I,
  memory_limit: I,
  capability_denied: I,
  fail: I,
  cancel: I,
};

const TABLE: Record<RunnerExecutionPhase, Row> = {
  queued: {
    start: "starting",
    entered_handler: I,
    outbound_request: I,
    output_chunk: I,
    complete: I,
    timeout: I,
    memory_limit: I,
    capability_denied: "capability_denied",
    fail: "failed",
    cancel: "cancelled",
  },
  starting: {
    start: I,
    entered_handler: "running",
    outbound_request: I,
    output_chunk: "starting",
    complete: I,
    timeout: "timed_out",
    memory_limit: "memory_exceeded",
    capability_denied: "capability_denied",
    fail: "failed",
    cancel: "cancelled",
  },
  running: {
    start: I,
    entered_handler: I,
    outbound_request: "running",
    output_chunk: "running",
    complete: "completed",
    timeout: "timed_out",
    memory_limit: "memory_exceeded",
    capability_denied: "capability_denied",
    fail: "failed",
    cancel: "cancelled",
  },
  completed: TERMINAL_ROW,
  timed_out: TERMINAL_ROW,
  memory_exceeded: TERMINAL_ROW,
  output_exceeded: TERMINAL_ROW,
  network_limit_exceeded: TERMINAL_ROW,
  capability_denied: TERMINAL_ROW,
  failed: TERMINAL_ROW,
  cancelled: TERMINAL_ROW,
};

test("the table names every phase and every event", () => {
  expect(Object.keys(TABLE).sort()).toEqual(
    [...RUNNER_EXECUTION_PHASES].sort(),
  );
  for (const row of Object.values(TABLE))
    expect(Object.keys(row).sort()).toEqual(
      [...RUNNER_EXECUTION_EVENT_TYPES].sort(),
    );
  expect(
    RUNNER_EXECUTION_PHASES.length * RUNNER_EXECUTION_EVENT_TYPES.length,
  ).toBe(110);
});

for (const phase of RUNNER_EXECUTION_PHASES) {
  for (const type of RUNNER_EXECUTION_EVENT_TYPES) {
    const expected = TABLE[phase][type];
    it.effect(`${phase} + ${type} -> ${expected ?? "ignored"}`, () =>
      Effect.sync(() => {
        const state = { ...initialRunnerExecution(), phase };
        const next = transitionRunnerExecution(state, EVENTS[type]);
        if (expected === null) {
          expect(next.accepted).toBe(false);
          expect(next.state).toBe(state);
          return;
        }
        expect(next.accepted).toBe(true);
        expect(next.state.phase).toBe(expected);
        if (expected === "capability_denied")
          expect(next.state.reason).toBe("Missing capability: read:tasks");
      }),
    );
  }
}

it.effect("the eleventh outbound request ends the run", () =>
  Effect.sync(() => {
    let state = { ...initialRunnerExecution(), phase: "running" as const };
    for (let i = 1; i <= DEFAULT_RUNNER_LIMITS.maxOutboundRequests; i++) {
      const next = transitionRunnerExecution(state, {
        type: "outbound_request",
      });
      expect(next.state.phase).toBe("running");
      expect(next.state.outboundRequests).toBe(i);
      state = next.state as typeof state;
    }
    const eleventh = transitionRunnerExecution(state, {
      type: "outbound_request",
    });
    expect(eleventh.state.phase).toBe("network_limit_exceeded");
    expect(eleventh.state.outboundRequests).toBe(10);
  }),
);

it.effect("output past the byte limit ends the run", () =>
  Effect.sync(() => {
    const state = { ...initialRunnerExecution(), phase: "running" as const };
    const atLimit = transitionRunnerExecution(state, {
      type: "output_chunk",
      bytes: DEFAULT_RUNNER_LIMITS.maxOutputBytes,
    });
    expect(atLimit.state.phase).toBe("running");
    const over = transitionRunnerExecution(atLimit.state, {
      type: "output_chunk",
      bytes: 1,
    });
    expect(over.state.phase).toBe("output_exceeded");
  }),
);

it.effect("limits default safely and never pass the ceilings", () =>
  Effect.sync(() => {
    expect(resolveRunnerLimits()).toEqual(DEFAULT_RUNNER_LIMITS);
    expect(DEFAULT_RUNNER_LIMITS).toMatchObject({
      cpuTimeoutMs: 50,
      maxMemoryBytes: 32 * 1024 * 1024,
      maxOutputBytes: 1024 * 1024,
      maxOutboundRequests: 10,
    });
    expect(
      resolveRunnerLimits({
        cpuTimeoutMs: 10_000_000,
        maxOutboundRequests: Infinity,
        maxMemoryBytes: -1,
      }),
    ).toMatchObject({
      cpuTimeoutMs: RUNNER_LIMIT_CEILINGS.cpuTimeoutMs,
      maxOutboundRequests: DEFAULT_RUNNER_LIMITS.maxOutboundRequests,
      maxMemoryBytes: DEFAULT_RUNNER_LIMITS.maxMemoryBytes,
    });
  }),
);
