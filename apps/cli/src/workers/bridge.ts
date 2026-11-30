import { installProbeRouter } from "../proc.js";
import type {
  SharedWorkerThreadPool,
  WorkerRequestHost,
} from "../daemon-pool-worker-host.js";
import type { KnownValue } from "../known-value-redaction.js";
import type { WorkerHost, WorkerHostOptions } from "./host.js";
import type { ProbeResult } from "./operations.js";
import { WorkerOperationError, WorkerUnavailable } from "./worker-errors.js";
import {
  initialSupervisor,
  transitionLifecycle,
  type SupervisorEvent,
} from "./pool-supervisor-state.js";
import {
  HEALTHY_WORKER_HEALTH,
  type WorkerHealth,
} from "@codecast/machines/worker-health";

const poolPolicy = {
  backoff: [30_000, 60_000, 120_000, 300_000],
  startCode: "worker_pool_start_failed",
  faultCode: "worker_pool_restart_limit",
  healthyMs: 600_000,
};
const probePolicy = {
  backoff: [30_000],
  startCode: "probe_start_failed",
  faultCode: "probe_restart_limit",
};
type Redaction = {
  version: number;
  lastGoodVersion: number;
  snapshot?: SharedArrayBuffer;
  failed: boolean;
  fingerprint?: string;
};
let pool = {
  ...initialSupervisor<SharedWorkerThreadPool>(),
  redaction: { version: 0, lastGoodVersion: 0, failed: false } as Redaction,
};
let probe = initialSupervisor<WorkerHost>();
let nextGeneration = 0;
let probeOptions: WorkerHostOptions | undefined;
let exitThreads: (() => void) | undefined;
let poolTimer: ReturnType<typeof setTimeout> | undefined;
let probeTimer: ReturnType<typeof setTimeout> | undefined;
const poolStarts = new Map<number, AbortController>();
const probeStarts = new Map<number, AbortController>();
const probeHosts = new Set<WorkerHost>();
const poolWaiters = new Map<number, () => void>();
const probeWaiters = new Map<number, () => void>();
let closeWorkers: Promise<void> | undefined;
let finishClose: (() => void) | undefined;
let probeRuntime: typeof import("./operations.js") | undefined;
let onActive: (() => void) | undefined;
let onGenerationEnded:
  | ((incarnation: number, generation: number) => void)
  | undefined;
let onHealth:
  | ((side: "workerPoolHealth" | "probeHealth", health: WorkerHealth) => void)
  | undefined;
let log: ((line: string) => void) | undefined;

export function observeDaemonWorkers(options: {
  onActive: () => void;
  onHealth: NonNullable<typeof onHealth>;
  log: NonNullable<typeof log>;
}) {
  onActive = options.onActive;
  onHealth = options.onHealth;
  log = options.log;
}

export function observeWorkerGenerations(
  handler: NonNullable<typeof onGenerationEnded>,
) {
  onGenerationEnded = handler;
}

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
type PoolEvent = SupervisorEvent<SharedWorkerThreadPool> | SnapshotEvent;

function transitionPool(event: PoolEvent) {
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

function finishWaiters(
  waiters: Map<number, () => void>,
  state: typeof probe | typeof pool,
) {
  for (const [epoch, resolve] of waiters) {
    if (state.epoch !== epoch || state.stage !== "starting") {
      waiters.delete(epoch);
      resolve();
    }
  }
  if (pool.stage === "closed" && probe.stage === "closed") finishClose?.();
}

function runPoolEvent(event: PoolEvent): void {
  const previous = pool;
  const { state, actions, snapshotChanged } = transitionPool(event);
  pool = state;
  for (const action of actions) {
    switch (action.type) {
      case "clear":
        clearTimeout(poolTimer);
        break;
      case "abort":
        for (const controller of poolStarts.values()) controller.abort();
        break;
      case "stop":
        void action.host
          .close()
          .finally(() => runPoolEvent({ type: "stopped" }));
        break;
      case "timer":
        poolTimer = setTimeout(() => runPoolEvent(action.event), action.ms);
        poolTimer.unref();
        break;
      case "start":
        void startPool(action.epoch, action.incarnation);
        break;
      case "activate":
        onActive?.();
        break;
    }
  }
  if (snapshotChanged) {
    const { version, lastGoodVersion, snapshot, failed } = state.redaction;
    if (failed && !previous.redaction.failed)
      log?.("Worker redaction snapshot failed");
    if (pool.stage === "active") {
      pool.host?.pushVersion({
        type: "version",
        version,
        snapshot: version === lastGoodVersion ? snapshot : undefined,
      });
      if (!failed) onActive?.();
    }
  }
  if (event.type !== "exit" && previous.health !== pool.health)
    publishHealth("workerPoolHealth", pool.health);
  finishWaiters(poolWaiters, pool);
}

async function startPool(epoch: number, incarnation: number) {
  const controller = new AbortController();
  const startVersion = pool.redaction;
  poolStarts.set(epoch, controller);
  let host: SharedWorkerThreadPool | undefined;
  try {
    const module = await import("../daemon-pool-worker-host.js");
    exitThreads = module.exitWorkerThreads;
    await redactionPending;
    controller.signal.throwIfAborted();
    host = await module.SharedWorkerThreadPool.start({
      incarnation,
      generationAllocator: {
        peek: () => nextGeneration + 1,
        use: (generation) => {
          nextGeneration = generation;
        },
      },
      poolVersion: startVersion.version,
      lastGoodVersion: startVersion.lastGoodVersion,
      lastGoodSnapshot: startVersion.snapshot,
      onFault: () => runPoolEvent({ type: "fault", epoch, now: Date.now() }),
      onGenerationEnded: (owner, generation) =>
        onGenerationEnded?.(owner, generation),
    });
    await host
      .createKindHost("scan")
      .request("ping", null, { timeoutMs: 10_000, signal: controller.signal });
    await redactionPending;
    if (epoch === pool.epoch && !controller.signal.aborted) {
      const current = pool.redaction;
      if (current.lastGoodVersion > startVersion.lastGoodVersion) {
        host.pushVersion({
          type: "version",
          version: current.lastGoodVersion,
          snapshot: current.snapshot,
        });
      }
      if (
        current.version > current.lastGoodVersion &&
        current.version > startVersion.version
      ) {
        host.pushVersion({ type: "version", version: current.version });
      }
    }
    runPoolEvent({ type: "started", epoch, host });
  } catch {
    await host?.close();
    runPoolEvent({ type: "failed", epoch, now: Date.now() });
  } finally {
    poolStarts.delete(epoch);
  }
}

function transitionProbe(event: SupervisorEvent<WorkerHost>) {
  return transitionLifecycle(probe, event, probePolicy);
}

function runProbeEvent(event: SupervisorEvent<WorkerHost>): void {
  const previous = probe;
  const { state, actions } = transitionProbe(event);
  probe = state;
  for (const action of actions) {
    switch (action.type) {
      case "clear":
        clearTimeout(probeTimer);
        break;
      case "abort":
        for (const controller of probeStarts.values()) controller.abort();
        break;
      case "stop":
        void stopProbe(action.host).finally(() =>
          runProbeEvent({ type: "stopped" }),
        );
        break;
      case "timer":
        probeTimer = setTimeout(() => runProbeEvent(action.event), action.ms);
        probeTimer.unref();
        break;
      case "start":
        void startProbe(action.epoch);
        break;
      case "activate":
        break;
    }
  }
  if (event.type !== "exit" && previous.health !== probe.health)
    publishHealth("probeHealth", probe.health);
  finishWaiters(probeWaiters, probe);
}

async function stopProbe(host: WorkerHost) {
  try {
    await host.close();
  } finally {
    probeHosts.delete(host);
  }
}

async function startProbe(epoch: number) {
  const controller = new AbortController();
  const options = probeOptions;
  probeStarts.set(epoch, controller);
  let worker: WorkerHost | undefined;
  try {
    const [
      { WorkerHost },
      operations,
      { fileURLToPath },
      { isCompiledWorkerEntry },
    ] = await Promise.all([
      import("./host.js"),
      import("./operations.js"),
      import("node:url"),
      import("./invocation.js"),
    ]);
    probeRuntime = operations;
    controller.signal.throwIfAborted();
    const invocation =
      options?.invocation ??
      (!import.meta.url.endsWith(".ts") ||
      isCompiledWorkerEntry(import.meta.url)
        ? undefined
        : {
            command: process.execPath,
            args: [
              "--smol",
              fileURLToPath(new URL("./probe-entry.ts", import.meta.url)),
            ],
          });
    worker = new WorkerHost("probe", {
      ...options,
      invocation,
      onFault: () => runProbeEvent({ type: "fault", epoch, now: Date.now() }),
    });
    probeHosts.add(worker);
    await worker.request("ping", null, {
      timeoutMs: 10_000,
      signal: controller.signal,
    });
    runProbeEvent({ type: "started", epoch, host: worker });
  } catch {
    if (worker) await stopProbe(worker);
    runProbeEvent({ type: "failed", epoch, now: Date.now() });
  } finally {
    probeStarts.delete(epoch);
  }
}

function publishHealth(
  side: "workerPoolHealth" | "probeHealth",
  health: WorkerHealth,
) {
  if (health.retryAt)
    log?.(`${health.code}; retry at ${new Date(health.retryAt).toISOString()}`);
  onHealth?.(side, { ...health });
}

export async function configureDaemonWorkers(
  options: { probe?: WorkerHostOptions } = {},
): Promise<void> {
  if (pool.stage === "closing" || probe.stage === "closing")
    throw new WorkerUnavailable("closing");
  installProbeRouter(routeProbe);
  closeWorkers = undefined;
  probeOptions = options.probe;
  const poolReady = new Promise<void>((resolve) =>
    poolWaiters.set(pool.epoch + 1, resolve),
  );
  const probeReady = new Promise<void>((resolve) =>
    probeWaiters.set(probe.epoch + 1, resolve),
  );
  runPoolEvent({ type: "configure" });
  runProbeEvent({ type: "configure" });
  await Promise.all([poolReady, probeReady]);
}

export function closeDaemonWorkers(): Promise<void> {
  if (closeWorkers) return closeWorkers;
  closeWorkers = new Promise<void>((resolve) => {
    finishClose = resolve;
  });
  runPoolEvent({ type: "close" });
  runProbeEvent({ type: "close" });
  return closeWorkers;
}

export function resetDaemonWorkersForTest(): void {
  if (pool.stage !== "closed" || probe.stage !== "closed")
    throw new Error("close workers before reset");
  runPoolEvent({ type: "reset" });
  runProbeEvent({ type: "reset" });
  closeWorkers = undefined;
  finishClose = undefined;
  onActive = onHealth = log = undefined;
}

export function exitDaemonWorkersSync(): void {
  runPoolEvent({ type: "exit" });
  runProbeEvent({ type: "exit" });
  exitThreads?.();
  for (const host of probeHosts) void host.close();
}

export function activeProbeWorker(): WorkerHost | undefined {
  return probe.host;
}

export function daemonWorkerHealth() {
  return { pool: { ...pool.health }, probe: { ...probe.health } };
}

let snapshotWire: typeof import("./pool-wire.js") | undefined;
let redactionPending: Promise<void> | undefined;

function applySnapshot(values: KnownValue[] | null): void {
  if (!values) {
    runPoolEvent({ type: "snapshot" });
    return;
  }
  try {
    const body = snapshotWire!.encodeWorkerBody(values);
    if (
      body.byteLength >
      snapshotWire!.DEFAULT_WORKER_POOL_CONFIG.maxSnapshotBytes
    )
      throw new Error("snapshot above cap");
    runPoolEvent({
      type: "snapshot",
      body,
      fingerprint: String(Bun.hash(new Uint8Array(body))),
    });
  } catch {
    runPoolEvent({ type: "snapshot" });
  }
}

export function refreshWorkerRedaction(
  values: KnownValue[] | null,
): Promise<void> {
  if (snapshotWire) {
    applySnapshot(values);
    return Promise.resolve();
  }
  return (redactionPending = (redactionPending ?? Promise.resolve())
    .then(async () => {
      snapshotWire ??= await import("./pool-wire.js");
      applySnapshot(values);
    })
    .catch(() => runPoolEvent({ type: "snapshot" })));
}

function routePool(kind: WorkerRequestHost["kind"]): WorkerRequestHost {
  return {
    kind,
    get state() {
      const host = pool.host?.createKindHost(kind);
      return {
        kind,
        pid: host?.state.pid ?? null,
        generation: host?.state.generation ?? 0,
        pending: host?.state.pending ?? 0,
        disabled: pool.stage === "cooldown",
        retryAt: pool.health.retryAt,
        closed: pool.stage === "closing" || pool.stage === "closed",
      };
    },
    request(operation, payload, options) {
      if (pool.stage !== "active" || !pool.host)
        return Promise.reject(
          new WorkerUnavailable("worker pool unavailable", pool.health.retryAt),
        );
      return pool.host
        .createKindHost(kind)
        .request(operation, payload, options);
    },
  };
}

const scan = routePool("scan");
const ingest = routePool("ingest");

export function scanWorkerHost(): WorkerRequestHost | null {
  return daemonWorkersEnabled() ? scan : null;
}
export function ingestWorkerHost(): WorkerRequestHost | null {
  return daemonWorkersEnabled() ? ingest : null;
}
export function daemonWorkersEnabled(): boolean {
  return pool.stage !== "unconfigured";
}

export async function routeProbe<T>(
  file: string,
  args: string[],
  options: unknown,
  fallback: (options: unknown) => Promise<T>,
): Promise<T> {
  if (probe.stage === "unconfigured" || process.env.CODECAST_WORKER === "1")
    return fallback(options);
  const operations = (probeRuntime ??= await import("./operations.js"));
  const payload = operations.probeForExec(file, args, options);
  if (!payload) return fallback(options);
  if (!probe.host || probe.stage !== "active")
    throw new WorkerUnavailable("probe unavailable", probe.health.retryAt);
  const read = (await probe.host
    .request("read", payload, { timeoutMs: payload.options.timeout ?? 30_000 })
    .catch((error: unknown) => {
      if (
        !(error instanceof WorkerOperationError) ||
        error.message !== "deadline"
      )
        throw error;
      throw Object.assign(new Error(`${payload.operation} probe timed out`), {
        code: "ETIMEDOUT",
        status: null,
        signal: "SIGKILL",
        killed: true,
        stdout: "",
        stderr: "",
      });
    })) as ProbeResult;
  if (read.status === 0)
    return { stdout: read.stdout, stderr: read.stderr } as T;
  throw Object.assign(new Error(`${payload.operation} probe failed`), {
    ...read,
    code: read.code ?? read.status,
  });
}
