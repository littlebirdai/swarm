import type { HostGrant } from "./host-capabilities";

export type HostExtensionPhase =
  | "uninstalled"
  | "installed"
  | "starting"
  | "running"
  | "degraded"
  | "stopping"
  | "stopped"
  | "revoked"
  | "crashed";

export const HOST_EXTENSION_PHASES: readonly HostExtensionPhase[] = [
  "uninstalled",
  "installed",
  "starting",
  "running",
  "degraded",
  "stopping",
  "stopped",
  "revoked",
  "crashed",
];

export type CrashLoopPolicy = {
  readonly threshold: number;
  readonly windowMs: number;
};

export const DEFAULT_CRASH_LOOP: CrashLoopPolicy = {
  threshold: 3,
  windowMs: 60_000,
};

export type HostExtensionState = {
  readonly phase: HostExtensionPhase;
  readonly grant?: HostGrant;
  readonly crashTimes: readonly number[];
  readonly crashLoop: CrashLoopPolicy;
  readonly reason?: string;
};

export type HostExtensionEvent =
  | { readonly type: "install"; readonly grant: HostGrant }
  | { readonly type: "start" }
  | { readonly type: "ready" }
  | { readonly type: "heartbeat_timeout"; readonly at: number }
  | {
      readonly type: "process_crashed";
      readonly at: number;
      readonly reason?: string;
    }
  | { readonly type: "resource_exceeded"; readonly reason: string }
  | { readonly type: "stop" }
  | { readonly type: "stopped" }
  | { readonly type: "revoke" }
  | { readonly type: "uninstall" }
  | { readonly type: "update_grants"; readonly grant: HostGrant };

export type HostExtensionEventType = HostExtensionEvent["type"];

export const HOST_EXTENSION_EVENT_TYPES: readonly HostExtensionEventType[] = [
  "install",
  "start",
  "ready",
  "heartbeat_timeout",
  "process_crashed",
  "resource_exceeded",
  "stop",
  "stopped",
  "revoke",
  "uninstall",
  "update_grants",
];

export type HostTransition = {
  readonly state: HostExtensionState;
  readonly accepted: boolean;
};

export function initialHostExtension(
  crashLoop: CrashLoopPolicy = DEFAULT_CRASH_LOOP,
): HostExtensionState {
  return { phase: "uninstalled", crashTimes: [], crashLoop };
}

export function hostProcessExpected(phase: HostExtensionPhase): boolean {
  return (
    phase === "starting" ||
    phase === "running" ||
    phase === "degraded" ||
    phase === "stopping"
  );
}

const accept = (state: HostExtensionState): HostTransition => ({
  state,
  accepted: true,
});

const ignore = (state: HostExtensionState): HostTransition => ({
  state,
  accepted: false,
});

function crash(
  state: HostExtensionState,
  at: number,
  reason: string,
): HostTransition {
  const crashTimes = [
    ...state.crashTimes.filter((time) => at - time < state.crashLoop.windowMs),
    at,
  ];
  return crashTimes.length >= state.crashLoop.threshold
    ? accept({
        ...state,
        phase: "crashed",
        crashTimes,
        reason: `${reason}; ${crashTimes.length} crashes within ${state.crashLoop.windowMs} ms`,
      })
    : accept({ ...state, phase: "starting", crashTimes, reason });
}

const ACTIVE: ReadonlySet<HostExtensionPhase> = new Set([
  "starting",
  "running",
  "degraded",
]);

export function transitionHostExtension(
  state: HostExtensionState,
  event: HostExtensionEvent,
): HostTransition {
  const { phase } = state;
  if (phase === "uninstalled")
    return event.type === "install"
      ? accept({
          ...state,
          phase: "installed",
          grant: event.grant,
          crashTimes: [],
          reason: undefined,
        })
      : ignore(state);
  if (phase === "revoked")
    return event.type === "uninstall"
      ? accept({
          phase: "uninstalled",
          crashTimes: [],
          crashLoop: state.crashLoop,
        })
      : ignore(state);
  switch (event.type) {
    case "install":
      return ignore(state);
    case "uninstall":
      return accept({
        phase: "uninstalled",
        crashTimes: [],
        crashLoop: state.crashLoop,
      });
    case "revoke":
      return accept({ ...state, phase: "revoked", reason: "Grant revoked" });
    case "update_grants":
      return accept({ ...state, grant: event.grant });
    case "start":
      return phase === "installed" || phase === "stopped" || phase === "crashed"
        ? accept({
            ...state,
            phase: "starting",
            crashTimes: [],
            reason: undefined,
          })
        : ignore(state);
    case "ready":
      return phase === "starting" || phase === "degraded"
        ? accept({ ...state, phase: "running", reason: undefined })
        : ignore(state);
    case "heartbeat_timeout":
      if (phase === "running")
        return accept({
          ...state,
          phase: "degraded",
          reason: "Heartbeat missed",
        });
      return phase === "starting" || phase === "degraded"
        ? crash(state, event.at, "Heartbeat lost")
        : ignore(state);
    case "process_crashed":
      if (ACTIVE.has(phase))
        return crash(state, event.at, event.reason ?? "Process exited");
      return phase === "stopping"
        ? accept({ ...state, phase: "stopped" })
        : ignore(state);
    case "resource_exceeded":
      return ACTIVE.has(phase)
        ? accept({ ...state, phase: "stopping", reason: event.reason })
        : ignore(state);
    case "stop":
      return ACTIVE.has(phase)
        ? accept({ ...state, phase: "stopping" })
        : ignore(state);
    case "stopped":
      return phase === "stopping"
        ? accept({ ...state, phase: "stopped" })
        : ignore(state);
  }
}
