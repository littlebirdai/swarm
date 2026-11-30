import {
  HEALTHY_WORKER_HEALTH,
  STARTING_WORKER_HEALTH,
  type WorkerHealth,
} from "@codecast/machines/worker-health";

type Stage =
  | "unconfigured"
  | "starting"
  | "active"
  | "cooldown"
  | "recreating"
  | "closing"
  | "closed";
export type SupervisorState<Host> = {
  stage: Stage;
  epoch: number;
  incarnation: number;
  starts: ReadonlySet<number>;
  stopping: number;
  host?: Host;
  health: WorkerHealth;
  step: number;
};
export type SupervisorEvent<Host> =
  | { type: "configure" | "close" | "exit" | "reset" | "stopped" }
  | { type: "cooldown" | "healthy"; epoch: number }
  | { type: "started"; epoch: number; host: Host }
  | { type: "failed" | "fault"; epoch: number; now: number };

type Action<Host> =
  | { type: "start"; epoch: number; incarnation: number }
  | { type: "stop"; host: Host }
  | { type: "clear" | "abort" | "activate" }
  | { type: "timer"; event: SupervisorEvent<Host>; ms: number };

export const initialSupervisor = <Host>(): SupervisorState<Host> => ({
  stage: "unconfigured",
  epoch: 0,
  incarnation: 0,
  starts: new Set(),
  stopping: 0,
  health: HEALTHY_WORKER_HEALTH,
  step: 0,
});

export function transitionLifecycle<Host>(
  previous: SupervisorState<Host>,
  event: SupervisorEvent<Host>,
  policy: {
    backoff: readonly number[];
    startCode: string;
    faultCode: string;
    healthyMs?: number;
  },
  healthy = HEALTHY_WORKER_HEALTH,
) {
  const state = { ...previous, starts: new Set(previous.starts) };
  const actions: Action<Host>[] = [];
  const finish = () => ({ state, actions });
  const stop = (host: Host) => {
    state.stopping++;
    actions.push({ type: "stop", host });
  };
  const stopCurrent = () => {
    if (state.host) stop(state.host);
    delete state.host;
  };
  const start = () => {
    state.epoch++;
    state.incarnation++;
    state.starts.add(state.epoch);
    actions.push({
      type: "start",
      epoch: state.epoch,
      incarnation: state.incarnation,
    });
  };
  const cool = (code: string, now: number) => {
    const delay = policy.backoff[state.step];
    state.stage = "cooldown";
    state.health = { status: "degraded", code, retryAt: now + delay };
    state.step = Math.min(state.step + 1, policy.backoff.length - 1);
    actions.push(
      { type: "clear" },
      {
        type: "timer",
        event: { type: "cooldown", epoch: state.epoch },
        ms: delay,
      },
    );
  };
  const starting = () =>
    state.stage === "starting" || state.stage === "recreating";

  if (event.type === "started" || event.type === "failed")
    state.starts.delete(event.epoch);
  if ("epoch" in event && event.epoch !== state.epoch) {
    if (event.type === "started") stop(event.host);
  } else
    switch (event.type) {
      case "configure":
        if (state.stage === "closing") break;
        actions.push({ type: "clear" }, { type: "abort" });
        stopCurrent();
        state.stage = "starting";
        state.health = STARTING_WORKER_HEALTH;
        start();
        break;
      case "started":
        if (!starting()) {
          stop(event.host);
          break;
        }
        state.host = event.host;
        state.stage = "active";
        state.health = healthy;
        if (policy.healthyMs)
          actions.push({
            type: "timer",
            event: { type: "healthy", epoch: state.epoch },
            ms: policy.healthyMs,
          });
        actions.push({ type: "activate" });
        break;
      case "failed":
        if (starting()) cool(policy.startCode, event.now);
        break;
      case "fault":
        if (state.stage === "active") {
          stopCurrent();
          cool(policy.faultCode, event.now);
        } else if (starting()) {
          actions.push({ type: "abort" });
          cool(policy.startCode, event.now);
        }
        break;
      case "cooldown":
        if (state.stage !== "cooldown") break;
        state.stage = "recreating";
        start();
        break;
      case "healthy":
        if (state.stage === "active") state.step = 0;
        break;
      case "close":
        if (state.stage === "closing" || state.stage === "closed") break;
        actions.push({ type: "clear" }, { type: "abort" });
        state.epoch++;
        stopCurrent();
        state.stage = "closing";
        state.health = HEALTHY_WORKER_HEALTH;
        break;
      case "stopped":
        state.stopping = Math.max(0, state.stopping - 1);
        break;
      case "exit":
        actions.push({ type: "clear" }, { type: "abort" });
        state.epoch++;
        state.stage = "closed";
        delete state.host;
        break;
      case "reset":
        return {
          state: {
            ...initialSupervisor<Host>(),
            epoch: state.epoch,
            incarnation: state.incarnation,
          },
          actions,
        };
    }
  if (state.stage === "closing" && !state.starts.size && !state.stopping)
    state.stage = "closed";
  return finish();
}

export const poolPolicy = {
  backoff: [30_000, 60_000, 120_000, 300_000],
  startCode: "worker_pool_start_failed",
  faultCode: "worker_pool_restart_limit",
  healthyMs: 600_000,
};
type Redaction = {
  version: number;
  lastGoodVersion: number;
  snapshot?: SharedArrayBuffer;
  failed: boolean;
  fingerprint?: string;
};

type PoolSupervisorState<Host> = SupervisorState<Host> & {
  redaction: Redaction;
};

export const initialPoolSupervisor = <Host>(): PoolSupervisorState<Host> => ({
  ...initialSupervisor<Host>(),
  redaction: { version: 0, lastGoodVersion: 0, failed: false },
});

function healthFor(redaction: Redaction): WorkerHealth {
  return redaction.failed
    ? { status: "degraded", code: "redaction_snapshot_failed", retryAt: 0 }
    : HEALTHY_WORKER_HEALTH;
}

type SnapshotEvent = {
  type: "snapshot";
  body?: SharedArrayBuffer;
  fingerprint?: string;
};
export type PoolEvent<Host> = SupervisorEvent<Host> | SnapshotEvent;

export function transitionPool<Host>(
  pool: PoolSupervisorState<Host>,
  event: PoolEvent<Host>,
) {
  if (event.type !== "snapshot") {
    const next = transitionLifecycle(
      pool,
      event,
      poolPolicy,
      healthFor(pool.redaction),
    );
    return {
      state: {
        ...next.state,
        redaction:
          event.type === "reset"
            ? { version: 0, lastGoodVersion: 0, failed: false }
            : pool.redaction,
      },
      actions: next.actions,
      snapshotChanged: false,
    };
  }
  const previous = pool.redaction;
  if (
    event.body &&
    !previous.failed &&
    event.fingerprint === previous.fingerprint
  ) {
    return { state: pool, actions: [], snapshotChanged: false };
  }
  const version = previous.version + 1;
  const redaction = event.body
    ? {
        version,
        lastGoodVersion: version,
        snapshot: event.body,
        failed: false,
        fingerprint: event.fingerprint,
      }
    : { ...previous, version, failed: true };
  return {
    state: {
      ...pool,
      redaction,
      health: pool.stage === "active" ? healthFor(redaction) : pool.health,
    },
    actions: [],
    snapshotChanged: true,
  };
}
