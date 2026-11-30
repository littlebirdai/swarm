import { sameEpoch, type CacheEpoch } from "./protocol";

export type DisableScope = "account" | "permanent";

export type ConnectionState =
  | { kind: "idle" }
  | { kind: "waiting"; epoch: CacheEpoch; lockHeld: boolean }
  | { kind: "owner"; epoch: CacheEpoch; workerId: string }
  | { kind: "peer"; epoch: CacheEpoch; peerWorkerId: string }
  | { kind: "disabled"; reason: string; scope: DisableScope }
  | { kind: "closed" };

export type ConnectionEvent =
  | { type: "attach"; epoch: CacheEpoch }
  | { type: "lock-granted"; epoch: CacheEpoch }
  | { type: "own-worker-ready"; epoch: CacheEpoch; workerId: string }
  | { type: "peer-ready"; epoch: CacheEpoch; peerWorkerId: string }
  | { type: "peer-closing"; peerWorkerId: string }
  | { type: "clear-peer" }
  | { type: "lock-lost"; epoch: CacheEpoch }
  | { type: "detach" }
  | { type: "purge" }
  | { type: "disable"; reason: string; scope: DisableScope }
  | { type: "close" };

export const INITIAL_CONNECTION_STATE: ConnectionState = { kind: "idle" };

export function connectionEpoch(state: ConnectionState): CacheEpoch | null {
  if (
    state.kind === "waiting" ||
    state.kind === "owner" ||
    state.kind === "peer"
  ) {
    return state.epoch;
  }
  return null;
}

export function connectionHoldsLock(state: ConnectionState): boolean {
  return state.kind === "owner" || (state.kind === "waiting" && state.lockHeld);
}

export function connectionOwnedWorkerReady(state: ConnectionState): boolean {
  return state.kind === "owner";
}

export function connectionKnownWorkerId(state: ConnectionState): string | null {
  if (state.kind === "owner") return state.workerId;
  if (state.kind === "peer") return state.peerWorkerId;
  return null;
}

export function isConnectionClosed(state: ConnectionState): boolean {
  return state.kind === "closed";
}

export function isConnectionDisabled(state: ConnectionState): boolean {
  return state.kind === "disabled";
}

export function isConnectionPermanentlyDisabled(
  state: ConnectionState,
): boolean {
  return state.kind === "disabled" && state.scope === "permanent";
}

export function transitionConnection(
  state: ConnectionState,
  event: ConnectionEvent,
): ConnectionState {
  if (state.kind === "closed") return state;
  if (event.type === "close") return { kind: "closed" };
  if (event.type === "purge") {
    if (state.kind === "disabled" && state.scope === "permanent") return state;
    return { kind: "idle" };
  }
  if (state.kind === "disabled") {
    if (
      event.type === "disable" &&
      event.scope === "permanent" &&
      state.scope !== "permanent"
    ) {
      return { kind: "disabled", reason: event.reason, scope: "permanent" };
    }
    return state;
  }
  if (event.type === "disable") {
    return { kind: "disabled", reason: event.reason, scope: event.scope };
  }

  switch (event.type) {
    case "attach":
      return { kind: "waiting", epoch: event.epoch, lockHeld: false };

    case "detach":
      return { kind: "idle" };

    case "lock-granted": {
      if (state.kind === "owner") return state;
      const epoch = connectionEpoch(state);
      if (!epoch || !sameEpoch(epoch, event.epoch)) return state;
      return { kind: "waiting", epoch, lockHeld: true };
    }

    case "own-worker-ready": {
      const epoch = connectionEpoch(state);
      if (
        !epoch ||
        !sameEpoch(epoch, event.epoch) ||
        !connectionHoldsLock(state)
      ) {
        return state;
      }
      return { kind: "owner", epoch, workerId: event.workerId };
    }

    case "peer-ready": {
      if (connectionHoldsLock(state)) return state;
      const epoch = connectionEpoch(state);
      if (!epoch || !sameEpoch(epoch, event.epoch)) return state;
      return { kind: "peer", epoch, peerWorkerId: event.peerWorkerId };
    }

    case "peer-closing": {
      if (state.kind !== "peer") return state;
      if (state.peerWorkerId !== event.peerWorkerId) return state;
      return { kind: "waiting", epoch: state.epoch, lockHeld: false };
    }

    case "clear-peer": {
      if (state.kind !== "peer") return state;
      return { kind: "waiting", epoch: state.epoch, lockHeld: false };
    }

    case "lock-lost": {
      const epoch = connectionEpoch(state);
      if (!epoch || !sameEpoch(epoch, event.epoch)) return state;
      if (!connectionHoldsLock(state)) return state;
      return { kind: "waiting", epoch, lockHeld: false };
    }
  }
}
