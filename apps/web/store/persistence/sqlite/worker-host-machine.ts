export type WorkerHostState =
  | { kind: "uninitialized" }
  | { kind: "opening" }
  | { kind: "ready" }
  | { kind: "draining" }
  | { kind: "closed" }
  | { kind: "failed"; reason: string };

export type WorkerHostEvent =
  | { type: "begin-open" }
  | { type: "open-ready" }
  | { type: "fail"; reason: string }
  | { type: "begin-drain" }
  | { type: "finish-close" };

export const INITIAL_WORKER_HOST_STATE: WorkerHostState = {
  kind: "uninitialized",
};

export function isWorkerHostReady(state: WorkerHostState): boolean {
  return state.kind === "ready";
}

export function canWorkerHostServeQueued(state: WorkerHostState): boolean {
  return state.kind === "ready" || state.kind === "draining";
}

export function isWorkerHostClosed(state: WorkerHostState): boolean {
  return state.kind === "closed";
}

export function isWorkerHostStopping(state: WorkerHostState): boolean {
  return state.kind === "draining" || state.kind === "closed";
}

export function workerHostFailure(state: WorkerHostState): string | null {
  return state.kind === "failed" ? state.reason : null;
}

export function transitionWorkerHost(
  state: WorkerHostState,
  event: WorkerHostEvent,
): WorkerHostState {
  if (state.kind === "closed") return state;
  switch (event.type) {
    case "begin-open":
      if (state.kind !== "uninitialized") return state;
      return { kind: "opening" };
    case "open-ready":
      if (state.kind !== "opening") return state;
      return { kind: "ready" };
    case "fail":
      if (state.kind === "failed" || state.kind === "draining") return state;
      return { kind: "failed", reason: event.reason };
    case "begin-drain":
      if (state.kind !== "ready") return state;
      return { kind: "draining" };
    case "finish-close":
      return { kind: "closed" };
  }
}
