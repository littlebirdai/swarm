import {
  attachmentChange,
  type AttachedAccount,
  type MemoryReason,
  type TokenChange,
} from "./epoch-ownership";
import {
  compareEpochOrder,
  epochId,
  sameEpoch,
  type CacheEpoch,
} from "./protocol";

export type PurgeRequest = {
  kind: "reset" | "signOut" | "switch";
  principal: string | null;
  skipPublish?: MemoryReason;
};
type Stage =
  | { kind: "warmSpare" | "cold" | "signedOut" | "closed" }
  | { kind: "tokenHold"; waiting?: PurgeRequest }
  | {
      kind: "ownerRead";
      waitingFor?: CacheEpoch;
      publishRestarts?: number;
      releasedToken?: true;
    }
  | { kind: "workerOpening"; epoch: CacheEpoch }
  | {
      kind: "ready";
      epoch: CacheEpoch;
      role: "owner" | "peer";
      workerId: string;
    }
  | {
      kind: "draining";
      epoch: CacheEpoch;
      role: "owner" | "peer";
      workerId: string;
      exit: "cold" | "closed" | "ownerRead";
    }
  | {
      kind: "rotating";
      epoch: CacheEpoch;
      phase: "lock" | "quiesce" | "copy";
    }
  | { kind: "quiesced"; epoch: CacheEpoch }
  | { kind: "memoryOnly"; reason: MemoryReason }
  | {
      kind: "purging";
      request: PurgeRequest;
      phase: "queued" | "locked";
      waiting?: PurgeRequest;
    };

export type ConnectionState = Readonly<
  Stage & {
    attachedAccount: AttachedAccount | null;
    unhealthy: number;
    clearPending: boolean;
  }
>;
export type ConnectionEvent =
  | { type: "claim" | "boot" | "resume" | "pageshow" }
  | { type: "close" | "pagehide" | "freeze" | "visibilityHidden" }
  | {
      type: "tokenHeld" | "tokenReleased" | "tokenChanged";
      source: "own" | "sibling";
      change?: TokenChange;
    }
  | { type: "signedOut" }
  | { type: "readOwner"; epoch: CacheEpoch }
  | {
      type: "ready";
      epoch: CacheEpoch;
      role: "owner" | "peer";
      workerId: string;
    }
  | { type: "peerClosing" }
  | { type: "lockGranted"; epoch: CacheEpoch }
  | { type: "storageCleared" | "retryOwner" | "ownerReady" | "quiesceEnded" }
  | { type: "epochChanged"; epoch: CacheEpoch; schemaVersion: number }
  | { type: "cacheCleared"; accountEpoch: number }
  | { type: "opfsQuota"; epochId: string; posted?: boolean }
  | { type: "memory"; reason: MemoryReason; attachment?: AttachedAccount }
  | {
      type: "unhealthy";
      epoch: CacheEpoch;
      panel?: boolean;
      schemaNewer?: boolean;
    }
  | { type: "healthy"; epoch: CacheEpoch }
  | { type: "quiesce"; epoch: CacheEpoch }
  | { type: "rotationPhase"; phase: "quiesce" | "copy" }
  | { type: "awaitRotation"; epoch: CacheEpoch }
  | { type: "copyFail" }
  | { type: "drain"; exit: "cold" | "closed" | "ownerRead" }
  | { type: "drainDone" | "lockLost" }
  | {
      type: "purge";
      request: PurgeRequest;
      token: "readable" | "unreadable" | "unparsable";
    }
  | { type: "purgeLocked" }
  | {
      type: "purgeFinished";
      result: "reboot" | "hold";
      retry: boolean;
      publishRestart?: boolean;
      reason?: MemoryReason;
      attachment?: AttachedAccount;
    };

export function permitsPurge(
  request: PurgeRequest,
  token: "readable" | "unreadable" | "unparsable",
) {
  return (
    token === "readable" || (token === "unreadable" && request.kind !== "reset")
  );
}

export function bindResetPublishPolicy(
  request: PurgeRequest,
  state: ConnectionState,
): PurgeRequest {
  if (request.kind !== "reset" || state.kind !== "memoryOnly") return request;
  const { reason } = state;
  return reason === "opfs" ||
    reason === "epochStore" ||
    reason === "schemaNewer"
    ? { ...request, skipPublish: reason }
    : request;
}

export function initialConnectionState(warmSpare: boolean): ConnectionState {
  return {
    kind: warmSpare ? "warmSpare" : "cold",
    attachedAccount: null,
    unhealthy: 0,
    clearPending: false,
  };
}

export function connectionEpoch(state: ConnectionState) {
  return "epoch" in state ? state.epoch : null;
}

export function transitionConnection(
  state: ConnectionState,
  event: ConnectionEvent,
): ConnectionState {
  const move = (
    stage: Stage,
    attachedAccount = state.attachedAccount,
    unhealthy = state.unhealthy,
    clearPending = state.clearPending,
  ): ConnectionState => ({
    ...stage,
    attachedAccount,
    unhealthy,
    clearPending,
  });
  const epoch = connectionEpoch(state);
  if (state.kind === "closed") return state;
  if (event.type === "close")
    return state.kind === "draining"
      ? move({ ...state, exit: "closed" })
      : move({ kind: "closed" });
  if (state.kind === "warmSpare")
    return event.type === "claim" ? move({ kind: "ownerRead" }) : state;

  switch (event.type) {
    case "claim":
    case "visibilityHidden":
      return state;
    case "boot":
    case "resume":
    case "pageshow":
      return state.kind === "cold" ? move({ kind: "ownerRead" }) : state;
    case "pagehide":
    case "freeze":
      return state.kind === "ready" && state.role === "owner"
        ? move({ ...state, kind: "draining", exit: "cold" })
        : state.kind === "memoryOnly" ||
            state.kind === "signedOut" ||
            state.kind === "tokenHold"
          ? state
          : move({ kind: "cold" });
    case "tokenHeld":
      if (state.kind === "purging") return state;
      return state.kind === "tokenHold" ? state : move({ kind: "tokenHold" });
    case "tokenReleased":
      if (state.kind !== "tokenHold") return state;
      return state.waiting
        ? move({ kind: "purging", request: state.waiting, phase: "queued" })
        : move({ kind: "ownerRead", releasedToken: true });
    case "tokenChanged": {
      if (
        state.kind === "cold" &&
        event.source === "own" &&
        event.change?.previous === null
      )
        return state;
      const clear = event.source === "sibling" || state.kind === "purging";
      if (state.kind === "purging" || state.kind === "tokenHold")
        return clear ? move(state, state.attachedAccount, 0, true) : state;
      return move({ kind: "ownerRead" }, state.attachedAccount, 0, clear);
    }
    case "signedOut":
      return state.kind === "ownerRead"
        ? move(
            { kind: "signedOut" },
            state.attachedAccount,
            0,
            state.releasedToken || state.clearPending,
          )
        : state;
    case "readOwner": {
      if (state.kind !== "ownerRead") return state;
      const change = attachmentChange(state.attachedAccount, event.epoch);
      return move(
        { kind: "workerOpening", epoch: event.epoch },
        event.epoch,
        change === "account" ? 0 : state.unhealthy,
        false,
      );
    }
    case "ready":
      if (
        !epoch ||
        (state.kind !== "workerOpening" && state.kind !== "rotating") ||
        (state.kind === "workerOpening" && !sameEpoch(epoch, event.epoch))
      )
        return state;
      return move(
        {
          kind: "ready",
          epoch: event.epoch,
          role: event.role,
          workerId: event.workerId,
        },
        event.epoch,
      );
    case "lockGranted":
      return state.kind === "ready" &&
        state.role === "peer" &&
        sameEpoch(state.epoch, event.epoch)
        ? move({ kind: "workerOpening", epoch: state.epoch })
        : state;
    case "peerClosing":
      return state.kind === "ready" && state.role === "peer"
        ? move({ kind: "workerOpening", epoch: state.epoch })
        : state;
    case "storageCleared":
      return state.kind === "purging" ||
        state.kind === "signedOut" ||
        state.kind === "tokenHold" ||
        state.kind === "cold" ||
        state.kind === "ownerRead" ||
        state.kind === "memoryOnly"
        ? state
        : move({ kind: "ownerRead" });
    case "retryOwner":
      return state.kind === "signedOut" ||
        state.kind === "tokenHold" ||
        state.kind === "purging"
        ? state
        : move({ kind: "ownerRead" });
    case "quiesceEnded":
      return state.kind === "quiesced" ? move({ kind: "ownerRead" }) : state;
    case "ownerReady":
      return state.kind === "memoryOnly" && state.reason === "panelNoOwner"
        ? move({ kind: "ownerRead" })
        : state;
    case "epochChanged": {
      if (state.kind === "ownerRead" && state.waitingFor)
        return compareEpochOrder(event.epoch, state.waitingFor) > 0
          ? move({ kind: "ownerRead" })
          : state;
      if (
        state.kind === "purging" ||
        state.kind === "tokenHold" ||
        state.kind === "signedOut" ||
        state.kind === "cold" ||
        state.kind === "ownerRead"
      )
        return state;
      if (state.kind === "memoryOnly") {
        if (state.reason === "panelNoOwner") return move({ kind: "ownerRead" });
        return event.epoch.schemaVersion === event.schemaVersion &&
          event.epoch.accountEpoch > (state.attachedAccount?.accountEpoch ?? 0)
          ? move({ kind: "ownerRead" }, state.attachedAccount, 0, true)
          : state;
      }
      if (epoch && compareEpochOrder(event.epoch, epoch) <= 0) return state;
      if (event.epoch.schemaVersion > event.schemaVersion)
        return move({ kind: "memoryOnly", reason: "schemaNewer" });
      if (event.epoch.schemaVersion < event.schemaVersion) return state;
      if (
        state.kind === "ready" &&
        state.role === "owner" &&
        event.epoch.accountEpoch === state.epoch.accountEpoch &&
        event.epoch.principal === state.epoch.principal
      )
        return move({ ...state, kind: "draining", exit: "ownerRead" });
      if (
        state.kind === "draining" &&
        event.epoch.accountEpoch === state.epoch.accountEpoch
      )
        return state;
      return move({ kind: "ownerRead" });
    }
    case "cacheCleared":
      return event.accountEpoch > (state.attachedAccount?.accountEpoch ?? 0) &&
        state.kind !== "purging" &&
        state.kind !== "ownerRead" &&
        state.kind !== "tokenHold" &&
        state.kind !== "signedOut" &&
        state.kind !== "cold"
        ? move({ kind: "ownerRead" }, state.attachedAccount, 0, true)
        : state;
    case "opfsQuota":
      return state.kind !== "draining" &&
        (!event.posted || state.kind !== "rotating") &&
        epoch &&
        epochId(epoch) === event.epochId
        ? move({ kind: "memoryOnly", reason: "opfsQuota" })
        : state;
    case "memory":
      return move(
        { kind: "memoryOnly", reason: event.reason },
        event.attachment ?? state.attachedAccount,
        state.unhealthy,
        event.attachment ? false : state.clearPending,
      );
    case "unhealthy":
      if (
        (state.kind !== "workerOpening" && state.kind !== "ready") ||
        !sameEpoch(epoch, event.epoch)
      )
        return state;
      if (event.schemaNewer)
        return move({ kind: "memoryOnly", reason: "schemaNewer" });
      if (event.panel)
        return state.kind === "ready"
          ? move({ kind: "workerOpening", epoch: event.epoch })
          : state;
      return state.unhealthy + 1 >= 3
        ? move(
            { kind: "memoryOnly", reason: "rotationLimit" },
            state.attachedAccount,
            state.unhealthy + 1,
          )
        : move(
            { kind: "rotating", epoch: event.epoch, phase: "lock" },
            state.attachedAccount,
            state.unhealthy + 1,
          );
    case "healthy":
      return state.kind === "ready" &&
        sameEpoch(epoch, event.epoch) &&
        state.unhealthy
        ? move(state, state.attachedAccount, 0)
        : state;
    case "quiesce":
      if (!sameEpoch(epoch, event.epoch)) return state;
      return state.kind === "ready" ||
        state.kind === "workerOpening" ||
        state.kind === "draining" ||
        (state.kind === "rotating" && state.phase === "lock")
        ? move({ kind: "quiesced", epoch: event.epoch })
        : state;
    case "awaitRotation":
      return state.kind === "rotating" && sameEpoch(state.epoch, event.epoch)
        ? move({ kind: "ownerRead", waitingFor: event.epoch })
        : state;
    case "rotationPhase":
      return state.kind === "rotating"
        ? move({ ...state, phase: event.phase })
        : state;
    case "copyFail":
      return state.kind === "rotating"
        ? move(state, state.attachedAccount, state.unhealthy + 1)
        : state;
    case "drain":
      return state.kind === "ready"
        ? move({ ...state, kind: "draining", exit: event.exit })
        : state;
    case "lockLost":
      if (state.kind === "ready" || state.kind === "workerOpening")
        return move({ kind: "workerOpening", epoch: state.epoch });
      return state.kind === "draining" ? move({ kind: state.exit }) : state;
    case "drainDone":
      return state.kind === "draining" ? move({ kind: state.exit }) : state;
    case "purge":
      if (state.kind === "signedOut" && event.request.kind !== "switch")
        return state;
      if (state.kind === "purging" && state.phase === "locked")
        return move(
          { ...state, waiting: event.request },
          state.attachedAccount,
          0,
          true,
        );
      if (!permitsPurge(event.request, event.token))
        return move(
          { kind: "tokenHold", waiting: event.request },
          state.attachedAccount,
          0,
          true,
        );
      return move(
        { kind: "purging", request: event.request, phase: "queued" },
        state.attachedAccount,
        0,
        true,
      );
    case "purgeLocked":
      return state.kind === "purging"
        ? move({ ...state, phase: "locked" })
        : state;
    case "purgeFinished": {
      if (state.kind !== "purging") return state;
      const waiting =
        state.waiting ?? (event.retry ? state.request : undefined);
      if (event.result === "hold") return move({ kind: "tokenHold", waiting });
      return waiting
        ? move({ kind: "purging", request: waiting, phase: "queued" })
        : event.reason
          ? move(
              { kind: "memoryOnly", reason: event.reason },
              event.attachment ?? state.attachedAccount,
              0,
              event.attachment ? false : state.clearPending,
            )
          : move({
              kind: "ownerRead",
              publishRestarts: event.publishRestart ? 1 : undefined,
            });
    }
  }
}
