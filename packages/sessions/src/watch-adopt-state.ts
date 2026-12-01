export type WatchAdoptPhase =
  | "observed"
  | "adopt_requested"
  | "adopting"
  | "owned"
  | "adopt_failed";

export const ownedAdoptTransports = ["sdk", "app-server", "acp"] as const;
export type AdoptTransport = (typeof ownedAdoptTransports)[number];

export type WatchAdoptState = {
  phase: WatchAdoptPhase;
  adoptEpoch: number;
  targetAgent?: string;
  targetTransport?: AdoptTransport;
  failureReason?: string;
};

export type WatchAdoptRecord = {
  phase: WatchAdoptPhase;
  adopt_epoch: number;
  target_agent?: string;
  target_transport?: AdoptTransport;
  failure_reason?: string;
};

export function deriveInitialWatchAdoptState({
  executionProtocolState,
  hasOwnedBinding,
  adoptRecord,
  closed = false,
}: {
  executionProtocolState?: string;
  hasOwnedBinding: boolean;
  adoptRecord?: WatchAdoptRecord;
  closed?: boolean;
}): WatchAdoptState {
  if (closed)
    return { phase: "observed", adoptEpoch: adoptRecord?.adopt_epoch ?? 0 };
  const ready = executionProtocolState === "fenced" && hasOwnedBinding;
  if (!adoptRecord)
    return { phase: ready ? "owned" : "observed", adoptEpoch: 0 };
  const { phase, adopt_epoch, target_agent, target_transport, failure_reason } =
    adoptRecord;
  return {
    phase: phase === "owned" && !ready ? "observed" : phase,
    adoptEpoch: adopt_epoch,
    ...(target_agent !== undefined && { targetAgent: target_agent }),
    ...(target_transport !== undefined && {
      targetTransport: target_transport,
    }),
    ...(failure_reason !== undefined && { failureReason: failure_reason }),
  };
}

export type WatchAdoptEvent =
  | {
      type: "request_adopt" | "retry_adopt";
      targetAgent: string;
      targetTransport: string;
      offeredOwnedAgents: readonly string[];
      actorAuthorized: boolean;
    }
  | { type: "daemon_claimed"; adoptEpoch: number }
  | { type: "owned_ready"; adoptEpoch: number; bindingEpoch: number }
  | { type: "adopt_failed"; adoptEpoch: number; reason: string }
  | { type: "dismiss_failure"; actorAuthorized: boolean }
  | { type: "session_closed" };

type TransitionError =
  | "unauthorized"
  | "no_owned_channel"
  | "unsupported_transport"
  | "already_adopting"
  | "already_owned"
  | "stale_epoch"
  | "invalid_binding_epoch"
  | "invalid_phase"
  | "epoch_exhausted";

export type WatchAdoptResult =
  | { ok: true; state: WatchAdoptState }
  | { ok: false; state: WatchAdoptState; error: TransitionError };

export function isAdoptTransport(
  transport: string,
): transport is AdoptTransport {
  return ownedAdoptTransports.some((owned) => owned === transport);
}

export function transitionWatchAdopt(
  state: WatchAdoptState,
  event: WatchAdoptEvent,
): WatchAdoptResult {
  const reject = (error: TransitionError): WatchAdoptResult => ({
    ok: false,
    state,
    error,
  });
  const accept = (next: WatchAdoptState): WatchAdoptResult => ({
    ok: true,
    state: next,
  });
  if ("adoptEpoch" in event && event.adoptEpoch !== state.adoptEpoch)
    return reject("stale_epoch");
  switch (event.type) {
    case "request_adopt":
    case "retry_adopt":
      if (event.actorAuthorized !== true) return reject("unauthorized");
      if (state.phase === "owned") return reject("already_owned");
      if (state.phase === "adopt_requested" || state.phase === "adopting")
        return reject("already_adopting");
      if (
        state.phase !==
        (event.type === "request_adopt" ? "observed" : "adopt_failed")
      )
        return reject("invalid_phase");
      if (!event.offeredOwnedAgents.includes(event.targetAgent))
        return reject("no_owned_channel");
      if (!isAdoptTransport(event.targetTransport))
        return reject("unsupported_transport");
      if (!Number.isSafeInteger(state.adoptEpoch + 1))
        return reject("epoch_exhausted");
      return accept({
        phase: "adopt_requested",
        adoptEpoch: state.adoptEpoch + 1,
        targetAgent: event.targetAgent,
        targetTransport: event.targetTransport,
      });
    case "daemon_claimed":
      return state.phase === "adopt_requested"
        ? accept({ ...state, phase: "adopting" })
        : reject("invalid_phase");
    case "owned_ready":
      if (state.phase !== "adopting") return reject("invalid_phase");
      if (
        !Number.isSafeInteger(event.bindingEpoch) ||
        event.bindingEpoch < state.adoptEpoch ||
        event.bindingEpoch < 1
      )
        return reject("invalid_binding_epoch");
      return accept({ ...state, phase: "owned" });
    case "adopt_failed":
      return state.phase === "adopt_requested" || state.phase === "adopting"
        ? accept({
            ...state,
            phase: "adopt_failed",
            failureReason: event.reason,
          })
        : reject("invalid_phase");
    case "dismiss_failure":
      if (event.actorAuthorized !== true) return reject("unauthorized");
      return state.phase === "adopt_failed"
        ? accept({ phase: "observed", adoptEpoch: state.adoptEpoch })
        : reject("invalid_phase");
    case "session_closed":
      return accept({ phase: "observed", adoptEpoch: state.adoptEpoch });
  }
}

export type RemoteInputAdmission =
  | { allowed: true }
  | {
      allowed: false;
      reason: "watch_only_no_inject" | "adopt_in_progress" | "adopt_failed";
    };

export function canInjectRemoteInput(
  state: WatchAdoptState,
): RemoteInputAdmission {
  switch (state.phase) {
    case "owned":
      return { allowed: true };
    case "observed":
      return { allowed: false, reason: "watch_only_no_inject" };
    case "adopt_requested":
    case "adopting":
      return { allowed: false, reason: "adopt_in_progress" };
    case "adopt_failed":
      return { allowed: false, reason: "adopt_failed" };
  }
}
