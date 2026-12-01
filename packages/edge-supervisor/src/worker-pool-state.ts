import {
  DEFAULT_WORKER_POOL_CONFIG,
  type PoolJob,
  type WorkerPoolAction,
  type WorkerPoolConfig,
  type WorkerPoolEvent,
  type WorkerPoolState,
  type WorkerSlotState,
} from "./worker-pool-types";

export * from "./worker-pool-types";

function emptySlot(slot: number, generation = 0): WorkerSlotState {
  return {
    slot,
    generation,
    status: "stopped",
    inflight: [],
    retryAtMs: 0,
    lastHeartbeatMs: 0,
    ackedVersion: -1,
    pushedVersion: 0,
    openCursors: 0,
    retainedBytes: 0,
    marked: false,
  };
}

export function createInitialWorkerPoolState(
  config = DEFAULT_WORKER_POOL_CONFIG,
  incarnation = 1,
  version = 0,
  lastGoodVersion = 0,
  snapshot = new SharedArrayBuffer(0),
): WorkerPoolState {
  return {
    status: "new",
    incarnation,
    version,
    lastGoodVersion,
    snapshot,
    workers: Array.from({ length: config.poolSize }, (_, slot) =>
      emptySlot(slot),
    ),
    queue: [],
    crashes: [],
    wakeUntil: -1,
    nextToken: 0,
  };
}

export function transitionWorkerPool(
  previous: WorkerPoolState,
  event: WorkerPoolEvent,
  config: WorkerPoolConfig,
  now: number,
  generation: number,
  wall?: number,
): { state: WorkerPoolState; actions: WorkerPoolAction[] } {
  const state: WorkerPoolState = {
    ...previous,
    workers: previous.workers.map((slot) => ({
      ...slot,
      inflight: [...slot.inflight],
    })),
    queue: [...previous.queue],
  };
  const actions: WorkerPoolAction[] = [];
  const finish = () => ({ state, actions });
  const waking = () => now <= state.wakeUntil;
  const identity = ({ slot, generation }: WorkerSlotState) => ({
    slot,
    generation,
  });
  const live = (slot: WorkerSlotState) =>
    slot.status !== "stopped" && slot.status !== "restarting";
  const ready = (slot: WorkerSlotState) =>
    slot.status === "ready" || slot.status === "busy";
  const disarm = (key: string) => actions.push({ type: "disarm", key });
  const reject = (job: PoolJob, reason: string) => {
    disarm(job.id);
    if (!job.cancelling) actions.push({ type: "reject", id: job.id, reason });
  };
  const clearSlotTimer = (slot: WorkerSlotState) => {
    if (slot.timer === undefined) return;
    disarm(`slot.${slot.slot}`);
    delete slot.timer;
  };
  const slotTimer = (slot: WorkerSlotState, delayMs: number) => {
    const token = ++state.nextToken;
    slot.timer = token;
    actions.push({
      type: "arm",
      key: `slot.${slot.slot}`,
      delayMs,
      event: {
        type: "slotTimer",
        ...identity(slot),
        incarnation: state.incarnation,
        token,
      },
    });
  };
  const spawn = (slot: WorkerSlotState) => {
    Object.assign(slot, emptySlot(slot.slot, generation), {
      status: "starting",
      lastHeartbeatMs: now,
    });
    actions.push({ type: "spawn", ...identity(slot) });
    slotTimer(slot, config.readyTimeoutMs);
  };
  const pinMatches = (job: PoolJob, slot: WorkerSlotState) =>
    !job.pin ||
    (job.pin.incarnation === state.incarnation &&
      job.pin.generation === slot.generation);
  const canSend = (job: PoolJob, slot: WorkerSlotState) =>
    ready(slot) &&
    slot.inflight.length < config.maxInflightPerWorker &&
    pinMatches(job, slot) &&
    slot.ackedVersion >= job.requiredRedactionVersion;
  const send = (slot: WorkerSlotState, job: PoolJob) => {
    slot.inflight.push(job);
    slot.status = "busy";
    actions.push({
      type: "send",
      ...identity(slot),
      job,
      budgetMs: Math.max(1, Math.ceil(job.deadlineMs - now)),
    });
  };
  const expiredReason = (job: PoolJob) =>
    job.requiredRedactionVersion > state.lastGoodVersion
      ? "redaction_not_ready"
      : "deadline";
  const dispatch = () => {
    if (state.status !== "running") return;
    state.queue = state.queue.filter((job) => {
      if (job.deadlineMs <= now) {
        reject(job, expiredReason(job));
        return false;
      }
      const slot = state.workers.find((candidate) => canSend(job, candidate));
      if (!slot) return true;
      send(slot, job);
      return false;
    });
  };
  const startForQueue = () => {
    if (
      !state.queue.length ||
      state.workers.some(
        (slot) => slot.status === "starting" || slot.status === "syncing",
      )
    )
      return;
    const slot = state.workers.find(
      (candidate) => candidate.status === "stopped",
    );
    if (slot) spawn(slot);
  };
  const terminate = (slot: WorkerSlotState, reason = "unavailable") => {
    clearSlotTimer(slot);
    if (live(slot)) actions.push({ type: "terminate", ...identity(slot) });
    for (const job of slot.inflight) reject(job, reason);
    state.queue = state.queue.filter((job) => {
      if (!job.pin || !pinMatches(job, slot)) return true;
      reject(job, reason);
      return false;
    });
    Object.assign(slot, emptySlot(slot.slot, slot.generation));
  };
  const finishDrain = () => {
    if (
      state.status === "draining" &&
      state.workers.every((slot) => slot.status === "stopped")
    )
      state.status = "stopped";
  };
  const rejectQueue = () => {
    for (const job of state.queue) reject(job, "unavailable");
    state.queue = [];
  };
  const stop = () => {
    state.status = "stopped";
    rejectQueue();
    for (const slot of state.workers) terminate(slot);
  };
  const crash = (slot: WorkerSlotState, reason: string, counted: boolean) => {
    if (!live(slot)) return;
    terminate(slot);
    if (state.status !== "running") {
      finishDrain();
      return;
    }
    state.crashes = state.crashes.filter(
      (time) => now - time < config.restartWindowMs,
    );
    if (counted) state.crashes.push(now);
    if (counted && state.crashes.length >= config.maxRestarts) {
      stop();
      actions.push({ type: "fault", reason });
      return;
    }
    const delay = counted
      ? (config.backoffMs[
          Math.min(state.crashes.length - 1, config.backoffMs.length - 1)
        ] ?? 1_000)
      : 0;
    slot.status = "restarting";
    slot.retryAtMs = now + delay;
    slotTimer(slot, delay);
    dispatch();
  };
  const release = (slot: WorkerSlotState) => {
    if (state.status === "draining") {
      if (!slot.inflight.length) terminate(slot);
      finishDrain();
      return;
    }
    slot.status = slot.inflight.length ? "busy" : "ready";
    if (slot.marked && !slot.inflight.length && slot.openCursors === 0) {
      terminate(slot);
      if (state.queue.length) spawn(slot);
    }
    dispatch();
  };
  const push = (slot: WorkerSlotState) => {
    slot.pushedVersion = state.lastGoodVersion;
    actions.push({
      type: "push",
      ...identity(slot),
      version: state.lastGoodVersion,
      snapshot: state.snapshot,
    });
  };

  if (state.status === "stopped" && event.type !== "submit")
    return { state: previous, actions };

  const sampledWall = event.type === "sweep" ? event.wall : wall;
  if (sampledWall !== undefined && state.status !== "new") {
    const prior = state.sweep;
    const gap = prior ? now - prior.mono : 0;
    const woke =
      prior &&
      (gap > 3 * config.heartbeatIntervalMs ||
        sampledWall - prior.wall - gap >= 30_000);
    if (event.type === "sweep" || woke)
      state.sweep = { wall: sampledWall, mono: now };
    if (woke) {
      state.wakeUntil =
        now + Math.max(config.wakeGraceMs, 2 * config.heartbeatIntervalMs);
      for (const slot of state.workers.filter(live)) slot.lastHeartbeatMs = now;
    }
  }

  switch (event.type) {
    case "start":
      if (state.status === "new") state.status = "running";
      break;
    case "stop":
      stop();
      break;
    case "drain":
      if (state.status === "draining") break;
      state.status = "draining";
      rejectQueue();
      for (const slot of state.workers) {
        if (slot.inflight.length) {
          clearSlotTimer(slot);
          slot.status = "draining";
        } else terminate(slot);
      }
      finishDrain();
      break;
    case "version":
      if (event.version <= state.version) break;
      state.version = event.version;
      if (!event.snapshot) break;
      state.lastGoodVersion = event.version;
      state.snapshot = event.snapshot;
      for (const slot of state.workers) {
        if (slot.status === "syncing" || ready(slot)) {
          push(slot);
          if (slot.timer === undefined) slotTimer(slot, config.readyTimeoutMs);
        }
      }
      break;
    case "submit": {
      const job = {
        ...event.job,
        requiredRedactionVersion: event.job.requiresRedaction
          ? state.version
          : 0,
      };
      if (state.status !== "running") {
        reject(job, "unavailable");
        break;
      }
      if (job.deadlineMs <= now) {
        reject(job, "deadline");
        break;
      }
      if (
        (job.pin && job.operation !== "scan") ||
        (job.pin &&
          !state.workers.some((slot) => ready(slot) && pinMatches(job, slot)))
      ) {
        reject(job, "unavailable");
        break;
      }
      const slot = state.workers.find((candidate) => canSend(job, candidate));
      if (
        !slot &&
        (state.queue.length >= config.maxQueue ||
          state.queue.reduce(
            (total, queued) => total + queued.bodyBytes,
            job.bodyBytes,
          ) > config.maxQueuedBytes)
      ) {
        reject(job, "queue_full");
        break;
      }
      actions.push({
        type: "arm",
        key: job.id,
        delayMs: job.deadlineMs - now,
        event: { type: "deadline", id: job.id },
      });
      if (slot) send(slot, job);
      else {
        state.queue.push(job);
        startForQueue();
      }
      break;
    }
    case "sweep": {
      if (!waking()) {
        for (const slot of state.workers.filter(live)) {
          if (now - slot.lastHeartbeatMs > config.heartbeatTimeoutMs)
            crash(slot, "worker heartbeat expired", true);
        }
      }
      break;
    }
    case "cancel":
    case "deadline":
    case "confirmation": {
      const queued = state.queue.find((job) => job.id === event.id);
      if (queued && event.type !== "confirmation") {
        state.queue = state.queue.filter((job) => job !== queued);
        reject(
          queued,
          event.type === "cancel" ? "cancelled" : expiredReason(queued),
        );
        break;
      }
      const slot = state.workers.find((worker) =>
        worker.inflight.some((job) => job.id === event.id),
      );
      const job = slot?.inflight.find((candidate) => candidate.id === event.id);
      if (!slot || !job) break;
      if (job.cancelling) {
        if (event.type === "confirmation")
          crash(slot, "worker cancellation expired", !waking());
        break;
      }
      if (event.type === "confirmation") break;
      if (event.type === "deadline" || job.deadlineMs <= now) {
        reject(job, "deadline");
        slot.inflight = slot.inflight.filter((candidate) => candidate !== job);
        crash(slot, "worker deadline expired", !waking());
        break;
      }
      reject(job, "cancelled");
      slot.inflight = slot.inflight.map((candidate) =>
        candidate === job ? { ...job, cancelling: true } : candidate,
      );
      actions.push({ type: "cancel", ...identity(slot), id: job.id });
      actions.push({
        type: "arm",
        key: job.id,
        delayMs: Math.min(config.cancelTimeoutMs, job.deadlineMs - now),
        event: { type: "confirmation", id: job.id },
      });
      break;
    }
    case "fault":
    case "slotTimer":
    case "message": {
      const slot = state.workers[event.slot];
      if (
        !slot ||
        event.incarnation !== state.incarnation ||
        slot.generation !== event.generation
      )
        break;
      if (event.type === "slotTimer") {
        if (event.token !== slot.timer) break;
        if (slot.status === "restarting") {
          clearSlotTimer(slot);
          if (slot.retryAtMs > now) slotTimer(slot, slot.retryAtMs - now);
          else if (state.queue.length) spawn(slot);
          else slot.status = "stopped";
        } else if (
          slot.status === "starting" ||
          slot.status === "syncing" ||
          ready(slot)
        )
          crash(slot, "worker acknowledgement expired", !waking());
        break;
      }
      if (!live(slot)) break;
      if (event.type === "fault") {
        crash(slot, event.reason, event.counted || !waking());
        break;
      }
      const message = event.message;
      if (message.type === "fatal") {
        crash(slot, message.reason, true);
        break;
      }
      if (message.type === "ready") {
        if (slot.status === "starting") {
          slot.status = "syncing";
          push(slot);
        }
        break;
      }
      if (message.type === "redactionAck") {
        if (message.version > slot.pushedVersion)
          crash(slot, "worker acknowledgement out of range", true);
        else if (
          slot.status !== "starting" &&
          message.version >= slot.ackedVersion
        ) {
          const progressed = message.version > slot.ackedVersion;
          slot.ackedVersion = message.version;
          if (slot.status === "draining") break;
          if (message.version === slot.pushedVersion) {
            clearSlotTimer(slot);
            if (slot.status === "syncing") slot.status = "ready";
            dispatch();
          } else if (progressed) slotTimer(slot, config.readyTimeoutMs);
        }
        break;
      }
      if (message.type === "heartbeat") {
        slot.openCursors = message.openCursors;
        slot.lastHeartbeatMs = now;
        slot.retainedBytes = message.retainedBytes;
        if (ready(slot)) {
          slot.marked = message.retainedBytes > config.retainedBytesWatermark;
          if (slot.marked && !slot.inflight.length && !slot.openCursors)
            release(slot);
        }
        break;
      }
      const job = slot.inflight.find(
        (candidate) => candidate.id === message.id,
      );
      if (!job) break;
      slot.openCursors = message.openCursors;
      if (job.cancelling !== (message.type === "cancelAck")) break;
      slot.inflight = slot.inflight.filter((candidate) => candidate !== job);
      if (
        message.type === "result" &&
        message.body.byteLength <= config.maxFrameBytes
      ) {
        disarm(job.id);
        actions.push({
          type: "resolve",
          id: job.id,
          generation: slot.generation,
          body: message.body,
        });
      } else {
        reject(
          job,
          message.type === "error" ? message.code : "result_too_large",
        );
      }
      release(slot);
      break;
    }
  }
  return finish();
}
