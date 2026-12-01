export type RunnerExecutionPhase =
  | "queued"
  | "starting"
  | "running"
  | "completed"
  | "timed_out"
  | "memory_exceeded"
  | "output_exceeded"
  | "network_limit_exceeded"
  | "capability_denied"
  | "failed"
  | "cancelled";

export type RunnerTerminalPhase = Exclude<
  RunnerExecutionPhase,
  "queued" | "starting" | "running"
>;

export const RUNNER_EXECUTION_PHASES: readonly RunnerExecutionPhase[] = [
  "queued",
  "starting",
  "running",
  "completed",
  "timed_out",
  "memory_exceeded",
  "output_exceeded",
  "network_limit_exceeded",
  "capability_denied",
  "failed",
  "cancelled",
];

export type RunnerLimits = {
  readonly cpuTimeoutMs: number;
  readonly wallTimeoutMs: number;
  readonly maxMemoryBytes: number;
  readonly maxOutputBytes: number;
  readonly maxOutboundRequests: number;
};

export const DEFAULT_RUNNER_LIMITS: RunnerLimits = {
  cpuTimeoutMs: 50,
  wallTimeoutMs: 5_000,
  maxMemoryBytes: 32 * 1024 * 1024,
  maxOutputBytes: 1024 * 1024,
  maxOutboundRequests: 10,
};

export const RUNNER_LIMIT_CEILINGS: RunnerLimits = {
  cpuTimeoutMs: 30_000,
  wallTimeoutMs: 120_000,
  maxMemoryBytes: 512 * 1024 * 1024,
  maxOutputBytes: 16 * 1024 * 1024,
  maxOutboundRequests: 100,
};

export function resolveRunnerLimits(
  requested: Partial<RunnerLimits> = {},
): RunnerLimits {
  const pick = (key: keyof RunnerLimits): number => {
    const value = requested[key];
    const chosen =
      typeof value === "number" && Number.isFinite(value) && value >= 0
        ? value
        : DEFAULT_RUNNER_LIMITS[key];
    return Math.min(chosen, RUNNER_LIMIT_CEILINGS[key]);
  };
  return {
    cpuTimeoutMs: pick("cpuTimeoutMs"),
    wallTimeoutMs: pick("wallTimeoutMs"),
    maxMemoryBytes: pick("maxMemoryBytes"),
    maxOutputBytes: pick("maxOutputBytes"),
    maxOutboundRequests: pick("maxOutboundRequests"),
  };
}

export type RunnerExecutionState = {
  readonly phase: RunnerExecutionPhase;
  readonly limits: RunnerLimits;
  readonly outputBytes: number;
  readonly outboundRequests: number;
  readonly reason?: string;
  readonly missingCapability?: string;
};

export type RunnerExecutionEvent =
  | { readonly type: "start" }
  | { readonly type: "entered_handler" }
  | { readonly type: "outbound_request" }
  | { readonly type: "output_chunk"; readonly bytes: number }
  | { readonly type: "complete" }
  | { readonly type: "timeout" }
  | { readonly type: "memory_limit"; readonly bytes: number }
  | {
      readonly type: "capability_denied";
      readonly capability: string;
      readonly reason?: string;
    }
  | { readonly type: "fail"; readonly reason: string }
  | { readonly type: "cancel" };

export type RunnerExecutionEventType = RunnerExecutionEvent["type"];

export const RUNNER_EXECUTION_EVENT_TYPES: readonly RunnerExecutionEventType[] =
  [
    "start",
    "entered_handler",
    "outbound_request",
    "output_chunk",
    "complete",
    "timeout",
    "memory_limit",
    "capability_denied",
    "fail",
    "cancel",
  ];

export type RunnerTransition = {
  readonly state: RunnerExecutionState;
  readonly accepted: boolean;
};

export function initialRunnerExecution(
  limits: RunnerLimits = DEFAULT_RUNNER_LIMITS,
): RunnerExecutionState {
  return { phase: "queued", limits, outputBytes: 0, outboundRequests: 0 };
}

export function isRunnerTerminal(
  phase: RunnerExecutionPhase,
): phase is RunnerTerminalPhase {
  return phase !== "queued" && phase !== "starting" && phase !== "running";
}

const accept = (state: RunnerExecutionState): RunnerTransition => ({
  state,
  accepted: true,
});

const ignore = (state: RunnerExecutionState): RunnerTransition => ({
  state,
  accepted: false,
});

function liveTransition(
  state: RunnerExecutionState,
  event: RunnerExecutionEvent,
): RunnerTransition {
  const { phase } = state;
  switch (event.type) {
    case "start":
      return phase === "queued"
        ? accept({ ...state, phase: "starting" })
        : ignore(state);
    case "entered_handler":
      return phase === "starting"
        ? accept({ ...state, phase: "running" })
        : ignore(state);
    case "outbound_request": {
      if (phase !== "running") return ignore(state);
      const outboundRequests = state.outboundRequests + 1;
      return outboundRequests > state.limits.maxOutboundRequests
        ? accept({
            ...state,
            phase: "network_limit_exceeded",
            reason: `Outbound request limit of ${state.limits.maxOutboundRequests} reached`,
          })
        : accept({ ...state, outboundRequests });
    }
    case "output_chunk": {
      if (phase === "queued") return ignore(state);
      const outputBytes = state.outputBytes + Math.max(0, event.bytes);
      return outputBytes > state.limits.maxOutputBytes
        ? accept({
            ...state,
            outputBytes,
            phase: "output_exceeded",
            reason: `Output exceeded ${state.limits.maxOutputBytes} bytes`,
          })
        : accept({ ...state, outputBytes });
    }
    case "complete":
      return phase === "running"
        ? accept({ ...state, phase: "completed" })
        : ignore(state);
    case "timeout":
      return phase === "queued"
        ? ignore(state)
        : accept({
            ...state,
            phase: "timed_out",
            reason: `Handler ran longer than its time limit`,
          });
    case "memory_limit":
      return phase === "queued"
        ? ignore(state)
        : accept({
            ...state,
            phase: "memory_exceeded",
            reason: `Memory grew by ${event.bytes} bytes, limit ${state.limits.maxMemoryBytes}`,
          });
    case "capability_denied":
      return accept({
        ...state,
        phase: "capability_denied",
        missingCapability: event.capability,
        reason: event.reason ?? `Missing capability: ${event.capability}`,
      });
    case "fail":
      return accept({ ...state, phase: "failed", reason: event.reason });
    case "cancel":
      return accept({ ...state, phase: "cancelled", reason: "Cancelled" });
  }
}

export function transitionRunnerExecution(
  state: RunnerExecutionState,
  event: RunnerExecutionEvent,
): RunnerTransition {
  if (isRunnerTerminal(state.phase)) return ignore(state);
  return liveTransition(state, event);
}
