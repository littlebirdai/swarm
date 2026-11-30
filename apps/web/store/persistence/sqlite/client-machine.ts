export type FlushPhase = "idle" | "buffered" | "flushing";

export type ClientState =
  | { kind: "sqlite"; hydrating: boolean; flush: FlushPhase }
  | { kind: "memory-fallback"; hydrating: boolean; reason: string }
  | { kind: "closed"; wasMemoryFallback: boolean };

export type ClientEvent =
  | { type: "set-hydrating"; value: boolean }
  | { type: "buffer-write" }
  | { type: "flush-start" }
  | { type: "flush-done"; hasMoreBuffered: boolean }
  | { type: "buffer-cleared" }
  | { type: "enter-memory-fallback"; reason: string }
  | { type: "recover-sqlite" }
  | { type: "close" };

export function initialClientState(opfsAvailable: boolean): ClientState {
  if (opfsAvailable) {
    return { kind: "sqlite", hydrating: false, flush: "idle" };
  }
  return {
    kind: "memory-fallback",
    hydrating: false,
    reason: "opfs-unsupported",
  };
}

export function isClientClosed(state: ClientState): boolean {
  return state.kind === "closed";
}

export function isClientHydrating(state: ClientState): boolean {
  return state.kind !== "closed" && state.hydrating;
}

export function isClientMemoryFallback(state: ClientState): boolean {
  return (
    state.kind === "memory-fallback" ||
    (state.kind === "closed" && state.wasMemoryFallback)
  );
}

export function transitionClient(
  state: ClientState,
  event: ClientEvent,
): ClientState {
  if (state.kind === "closed") return state;
  if (event.type === "close") {
    return {
      kind: "closed",
      wasMemoryFallback: state.kind === "memory-fallback",
    };
  }

  if (event.type === "set-hydrating") {
    return { ...state, hydrating: event.value };
  }

  if (event.type === "enter-memory-fallback") {
    if (state.kind === "memory-fallback") return state;
    return {
      kind: "memory-fallback",
      hydrating: state.hydrating,
      reason: event.reason,
    };
  }

  if (event.type === "recover-sqlite") {
    if (state.kind === "memory-fallback" && state.reason === "rotation-limit") {
      return { kind: "sqlite", hydrating: state.hydrating, flush: "idle" };
    }
    return state;
  }

  if (state.kind !== "sqlite") return state;

  switch (event.type) {
    case "buffer-write":
      return state.flush === "flushing"
        ? state
        : { ...state, flush: "buffered" };
    case "flush-start":
      if (state.flush !== "buffered") return state;
      return { ...state, flush: "flushing" };
    case "flush-done":
      return { ...state, flush: event.hasMoreBuffered ? "buffered" : "idle" };
    case "buffer-cleared":
      return state.flush === "flushing" ? state : { ...state, flush: "idle" };
  }
}
