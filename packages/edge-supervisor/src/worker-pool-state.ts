import {
  DEFAULT_WORKER_POOL_CONFIG,
  type PoolJob,
  type PoolStatus,
  type WorkerPoolAction,
  type WorkerPoolConfig,
  type WorkerPoolEvent,
  type WorkerPoolState,
  type WorkerSlotState,
} from "./worker-pool-types";

export {
  DEFAULT_WORKER_POOL_CONFIG,
  type PoolJob,
  type PoolStatus,
  type WorkerPoolAction,
  type WorkerPoolConfig,
  type WorkerPoolEvent,
  type WorkerPoolFailureReason,
  type WorkerPoolState,
  type WorkerSlotState,
  type WorkerSlotStatus,
} from "./worker-pool-types";

export function createInitialWorkerPoolState(
  config: WorkerPoolConfig = DEFAULT_WORKER_POOL_CONFIG,
): WorkerPoolState {
  const workers: WorkerSlotState[] = [];
  for (let slot = 0; slot < config.poolSize; slot++) {
    workers.push({
      slot,
      status: "stopped",
      generation: 0,
      inflight: [],
      retryAtMs: 0,
      lastHeartbeatMs: 0,
    });
  }
  return {
    status: "running",
    workers,
    queue: [],
    nextGeneration: 1,
    crashes: [],
  };
}

function compatibleForSlot(job: PoolJob, worker: WorkerSlotState): boolean {
  return (
    job.pinnedGeneration === undefined ||
    job.pinnedGeneration === worker.generation
  );
}

function updateWorker(
  workers: ReadonlyArray<WorkerSlotState>,
  slot: number,
  next: WorkerSlotState,
): ReadonlyArray<WorkerSlotState> {
  return workers.map((w) => (w.slot === slot ? next : w));
}

function dispatchQueueToSlot(
  state: WorkerPoolState,
  slot: number,
  config: WorkerPoolConfig,
  actions: WorkerPoolAction[],
): WorkerPoolState {
  const worker = state.workers[slot];
  if (!worker || (worker.status !== "ready" && worker.status !== "busy"))
    return state;
  let inflight = [...worker.inflight];
  const remaining: PoolJob[] = [];
  for (const job of state.queue) {
    if (
      inflight.length < config.maxInflightPerWorker &&
      compatibleForSlot(job, worker)
    ) {
      const dispatched: PoolJob = { ...job, attempts: job.attempts + 1 };
      inflight.push(dispatched);
      actions.push({
        type: "sendJob",
        slot,
        generation: worker.generation,
        job: dispatched,
      });
    } else {
      remaining.push(job);
    }
  }
  const nextWorker: WorkerSlotState = {
    ...worker,
    status: inflight.length > 0 ? "busy" : "ready",
    inflight,
  };
  return {
    ...state,
    workers: updateWorker(state.workers, slot, nextWorker),
    queue: remaining,
  };
}

function handleCrash(
  state: WorkerPoolState,
  slot: number,
  generation: number,
  reason: string,
  nowMs: number,
  waking: boolean,
  config: WorkerPoolConfig,
  actions: WorkerPoolAction[],
): WorkerPoolState {
  const worker = state.workers[slot];
  if (!worker || worker.generation !== generation) return state;
  if (worker.status === "stopped" || worker.status === "restarting")
    return state;

  actions.push({ type: "terminateWorker", slot, generation });

  const requeued: PoolJob[] = [];
  for (const job of worker.inflight) {
    if (
      state.status === "running" &&
      job.retryable &&
      job.pinnedGeneration === undefined &&
      job.attempts < job.maxAttempts &&
      nowMs < job.deadlineMs
    ) {
      requeued.push(job);
    } else {
      actions.push({
        type: "rejectJob",
        jobId: job.id,
        reason: "unavailable",
        message: reason,
      });
    }
  }

  const otherLive = state.workers.some(
    (w) =>
      w.slot !== slot &&
      (w.status === "starting" || w.status === "ready" || w.status === "busy"),
  );
  const keptQueue: PoolJob[] = [];
  for (const job of state.queue) {
    if (job.pinnedGeneration === generation || (!otherLive && !job.retryable)) {
      actions.push({
        type: "rejectJob",
        jobId: job.id,
        reason: "unavailable",
        message: reason,
      });
    } else {
      keptQueue.push(job);
    }
  }
  const nextQueue = [...requeued, ...keptQueue];

  let nextCrashes = state.crashes.filter(
    (t) => nowMs - t < config.restartWindowMs,
  );
  if (state.status === "running" && !waking) {
    nextCrashes = [...nextCrashes, nowMs];
  }

  const hitLimit =
    state.status === "running" &&
    !waking &&
    nextCrashes.length >= config.maxRestarts;

  if (state.status !== "running" || hitLimit) {
    const stoppedWorker: WorkerSlotState = {
      ...worker,
      status: "stopped",
      inflight: [],
      retryAtMs: 0,
    };
    const nextWorkers = updateWorker(state.workers, slot, stoppedWorker);
    const allStopped = nextWorkers.every((w) => w.status === "stopped");
    const nextStatus: PoolStatus =
      hitLimit || (state.status === "draining" && allStopped)
        ? "stopped"
        : state.status;
    if (nextStatus === "stopped") {
      for (const other of nextWorkers) {
        if (other.slot !== slot && other.status !== "stopped") {
          actions.push({
            type: "terminateWorker",
            slot: other.slot,
            generation: other.generation,
          });
          for (const job of other.inflight) {
            actions.push({
              type: "rejectJob",
              jobId: job.id,
              reason: "unavailable",
              message: reason,
            });
          }
        }
      }
      for (const job of nextQueue) {
        actions.push({
          type: "rejectJob",
          jobId: job.id,
          reason: "unavailable",
          message: reason,
        });
      }
      return {
        ...state,
        status: "stopped",
        workers: nextWorkers.map((w) => ({
          ...w,
          status: "stopped",
          inflight: [],
          retryAtMs: 0,
        })),
        queue: [],
        crashes: nextCrashes,
      };
    }
    return {
      ...state,
      status: nextStatus,
      workers: nextWorkers,
      queue: nextQueue,
      crashes: nextCrashes,
    };
  }

  const delayMs = waking
    ? 0
    : (config.backoffMs[
        Math.min(
          Math.max(nextCrashes.length - 1, 0),
          config.backoffMs.length - 1,
        )
      ] ?? 1_000);
  const restartingWorker: WorkerSlotState = {
    ...worker,
    status: "restarting",
    inflight: [],
    retryAtMs: nowMs + delayMs,
  };
  actions.push({ type: "scheduleRestart", slot, delayMs });

  let nextState: WorkerPoolState = {
    ...state,
    workers: updateWorker(state.workers, slot, restartingWorker),
    queue: nextQueue,
    crashes: nextCrashes,
  };
  for (const other of nextState.workers) {
    if (
      other.slot !== slot &&
      (other.status === "ready" || other.status === "busy") &&
      other.inflight.length < config.maxInflightPerWorker &&
      nextState.queue.length > 0
    ) {
      nextState = dispatchQueueToSlot(nextState, other.slot, config, actions);
    }
  }
  return nextState;
}

export function transitionWorkerPool(
  state: WorkerPoolState,
  event: WorkerPoolEvent,
  config: WorkerPoolConfig = DEFAULT_WORKER_POOL_CONFIG,
): {
  readonly state: WorkerPoolState;
  readonly actions: ReadonlyArray<WorkerPoolAction>;
} {
  const actions: WorkerPoolAction[] = [];

  switch (event.type) {
    case "submit": {
      const { job, nowMs } = event;
      if (state.status !== "running") {
        actions.push({
          type: "rejectJob",
          jobId: job.id,
          reason: "unavailable",
          message: "worker pool unavailable",
        });
        return { state, actions };
      }

      if (job.pinnedGeneration !== undefined) {
        const target = state.workers.find(
          (w) =>
            w.generation === job.pinnedGeneration &&
            (w.status === "ready" || w.status === "busy"),
        );
        if (!target) {
          actions.push({
            type: "rejectJob",
            jobId: job.id,
            reason: "unavailable",
            message: "worker generation unavailable",
          });
          return { state, actions };
        }
        if (target.inflight.length < config.maxInflightPerWorker) {
          const dispatched: PoolJob = { ...job, attempts: job.attempts + 1 };
          const nextWorker: WorkerSlotState = {
            ...target,
            status: "busy",
            inflight: [...target.inflight, dispatched],
          };
          actions.push({
            type: "sendJob",
            slot: target.slot,
            generation: target.generation,
            job: dispatched,
          });
          return {
            state: {
              ...state,
              workers: updateWorker(state.workers, target.slot, nextWorker),
            },
            actions,
          };
        }
        if (state.queue.length >= config.maxQueue) {
          actions.push({
            type: "rejectJob",
            jobId: job.id,
            reason: "queue_full",
            message: "worker queue full",
          });
          return { state, actions };
        }
        return { state: { ...state, queue: [...state.queue, job] }, actions };
      }

      const available = state.workers
        .filter(
          (w) =>
            (w.status === "ready" || w.status === "busy") &&
            w.inflight.length < config.maxInflightPerWorker,
        )
        .sort((a, b) => a.inflight.length - b.inflight.length)[0];

      if (available) {
        const dispatched: PoolJob = { ...job, attempts: job.attempts + 1 };
        const nextWorker: WorkerSlotState = {
          ...available,
          status: "busy",
          inflight: [...available.inflight, dispatched],
        };
        actions.push({
          type: "sendJob",
          slot: available.slot,
          generation: available.generation,
          job: dispatched,
        });
        return {
          state: {
            ...state,
            workers: updateWorker(state.workers, available.slot, nextWorker),
          },
          actions,
        };
      }

      const stopped = state.workers.find((w) => w.status === "stopped");
      if (stopped) {
        if (state.queue.length >= config.maxQueue) {
          actions.push({
            type: "rejectJob",
            jobId: job.id,
            reason: "queue_full",
            message: "worker queue full",
          });
          return { state, actions };
        }
        const generation = state.nextGeneration;
        const starting: WorkerSlotState = {
          ...stopped,
          status: "starting",
          generation,
          inflight: [],
          lastHeartbeatMs: nowMs,
        };
        actions.push({
          type: "spawnWorker",
          slot: stopped.slot,
          generation,
        });
        return {
          state: {
            ...state,
            nextGeneration: generation + 1,
            workers: updateWorker(state.workers, stopped.slot, starting),
            queue: [...state.queue, job],
          },
          actions,
        };
      }

      const hasStartingOrReady = state.workers.some(
        (w) =>
          w.status === "starting" ||
          w.status === "ready" ||
          w.status === "busy",
      );
      if (!hasStartingOrReady) {
        actions.push({
          type: "rejectJob",
          jobId: job.id,
          reason: "unavailable",
          message: "worker unavailable",
        });
        return { state, actions };
      }

      if (state.queue.length >= config.maxQueue) {
        actions.push({
          type: "rejectJob",
          jobId: job.id,
          reason: "queue_full",
          message: "worker queue full",
        });
        return { state, actions };
      }
      return { state: { ...state, queue: [...state.queue, job] }, actions };
    }

    case "workerReady": {
      const worker = state.workers[event.slot];
      if (
        !worker ||
        worker.generation !== event.generation ||
        worker.status !== "starting"
      ) {
        return { state, actions };
      }
      const readyWorker: WorkerSlotState = {
        ...worker,
        status: "ready",
        lastHeartbeatMs: event.nowMs,
      };
      const withReady: WorkerPoolState = {
        ...state,
        workers: updateWorker(state.workers, event.slot, readyWorker),
      };
      return {
        state: dispatchQueueToSlot(withReady, event.slot, config, actions),
        actions,
      };
    }

    case "workerHeartbeat": {
      const worker = state.workers[event.slot];
      if (
        !worker ||
        worker.generation !== event.generation ||
        worker.status === "stopped" ||
        worker.status === "restarting"
      ) {
        return { state, actions };
      }
      const updated: WorkerSlotState = {
        ...worker,
        lastHeartbeatMs: event.nowMs,
      };
      return {
        state: {
          ...state,
          workers: updateWorker(state.workers, event.slot, updated),
        },
        actions,
      };
    }

    case "jobCompleted": {
      const worker = state.workers[event.slot];
      if (!worker || worker.generation !== event.generation) {
        return { state, actions };
      }
      const index = worker.inflight.findIndex((j) => j.id === event.jobId);
      if (index === -1) return { state, actions };
      const nextInflight = worker.inflight.filter((j) => j.id !== event.jobId);
      if (event.ok) {
        actions.push({
          type: "resolveJob",
          jobId: event.jobId,
          generation: worker.generation,
          result: event.result,
        });
      } else {
        actions.push({
          type: "rejectJob",
          jobId: event.jobId,
          reason: "operation_failed",
          message: event.error ?? "operation_failed",
        });
      }
      if (worker.status === "draining") {
        const nextWorker: WorkerSlotState = {
          ...worker,
          status: nextInflight.length === 0 ? "stopped" : "draining",
          inflight: nextInflight,
        };
        if (nextInflight.length === 0) {
          actions.push({
            type: "terminateWorker",
            slot: worker.slot,
            generation: worker.generation,
          });
        }
        const nextWorkers = updateWorker(
          state.workers,
          worker.slot,
          nextWorker,
        );
        const allStopped = nextWorkers.every((w) => w.status === "stopped");
        return {
          state: {
            ...state,
            status:
              state.status === "draining" && allStopped
                ? "stopped"
                : state.status,
            workers: nextWorkers,
          },
          actions,
        };
      }
      const updatedWorker: WorkerSlotState = {
        ...worker,
        status: nextInflight.length > 0 ? "busy" : "ready",
        inflight: nextInflight,
      };
      const withUpdated: WorkerPoolState = {
        ...state,
        workers: updateWorker(state.workers, worker.slot, updatedWorker),
      };
      return {
        state: dispatchQueueToSlot(withUpdated, worker.slot, config, actions),
        actions,
      };
    }

    case "jobCancelled": {
      const queued = state.queue.find((j) => j.id === event.jobId);
      if (queued) {
        actions.push({
          type: "rejectJob",
          jobId: event.jobId,
          reason: "cancelled",
          message: "cancelled",
        });
        return {
          state: {
            ...state,
            queue: state.queue.filter((j) => j.id !== event.jobId),
          },
          actions,
        };
      }
      const owner = state.workers.find((w) =>
        w.inflight.some((j) => j.id === event.jobId),
      );
      if (!owner) return { state, actions };
      const nextInflight = owner.inflight.filter((j) => j.id !== event.jobId);
      actions.push({
        type: "rejectJob",
        jobId: event.jobId,
        reason: "cancelled",
        message: "cancelled",
      });
      actions.push({
        type: "cancelJob",
        slot: owner.slot,
        generation: owner.generation,
        jobId: event.jobId,
      });
      const nextWorker: WorkerSlotState = {
        ...owner,
        status:
          owner.status === "draining"
            ? nextInflight.length === 0
              ? "stopped"
              : "draining"
            : nextInflight.length > 0
              ? "busy"
              : "ready",
        inflight: nextInflight,
      };
      if (owner.status === "draining" && nextInflight.length === 0) {
        actions.push({
          type: "terminateWorker",
          slot: owner.slot,
          generation: owner.generation,
        });
      }
      const nextWorkers = updateWorker(state.workers, owner.slot, nextWorker);
      const allStopped = nextWorkers.every((w) => w.status === "stopped");
      const withUpdated: WorkerPoolState = {
        ...state,
        status:
          state.status === "draining" && allStopped ? "stopped" : state.status,
        workers: nextWorkers,
      };
      return {
        state:
          nextWorker.status === "ready" || nextWorker.status === "busy"
            ? dispatchQueueToSlot(withUpdated, owner.slot, config, actions)
            : withUpdated,
        actions,
      };
    }

    case "jobTimedOut": {
      const queued = state.queue.find((j) => j.id === event.jobId);
      if (queued) {
        actions.push({
          type: "rejectJob",
          jobId: event.jobId,
          reason: "deadline",
          message: "worker queue deadline",
        });
        return {
          state: {
            ...state,
            queue: state.queue.filter((j) => j.id !== event.jobId),
          },
          actions,
        };
      }
      const owner = state.workers.find((w) =>
        w.inflight.some((j) => j.id === event.jobId),
      );
      if (!owner) return { state, actions };
      return {
        state: handleCrash(
          state,
          owner.slot,
          owner.generation,
          "worker deadline",
          event.nowMs,
          false,
          config,
          actions,
        ),
        actions,
      };
    }

    case "workerCrashed": {
      return {
        state: handleCrash(
          state,
          event.slot,
          event.generation,
          event.reason,
          event.nowMs,
          event.waking,
          config,
          actions,
        ),
        actions,
      };
    }

    case "restartDue": {
      if (state.status !== "running") return { state, actions };
      const worker = state.workers[event.slot];
      if (!worker || worker.status !== "restarting") return { state, actions };
      if (event.nowMs < worker.retryAtMs) return { state, actions };
      if (state.queue.length === 0) {
        const idle: WorkerSlotState = {
          ...worker,
          status: "stopped",
          retryAtMs: 0,
        };
        return {
          state: {
            ...state,
            workers: updateWorker(state.workers, event.slot, idle),
          },
          actions,
        };
      }
      const generation = state.nextGeneration;
      const starting: WorkerSlotState = {
        ...worker,
        status: "starting",
        generation,
        inflight: [],
        retryAtMs: 0,
        lastHeartbeatMs: event.nowMs,
      };
      actions.push({
        type: "spawnWorker",
        slot: event.slot,
        generation,
      });
      return {
        state: {
          ...state,
          nextGeneration: generation + 1,
          workers: updateWorker(state.workers, event.slot, starting),
        },
        actions,
      };
    }

    case "drain": {
      if (state.status === "stopped") return { state, actions };
      for (const job of state.queue) {
        actions.push({
          type: "rejectJob",
          jobId: job.id,
          reason: "unavailable",
          message: "worker pool draining",
        });
      }
      const nextWorkers = state.workers.map((worker): WorkerSlotState => {
        if (worker.status === "stopped") return worker;
        if (worker.inflight.length > 0) {
          return { ...worker, status: "draining", retryAtMs: 0 };
        }
        if (worker.status !== "restarting") {
          actions.push({
            type: "terminateWorker",
            slot: worker.slot,
            generation: worker.generation,
          });
        }
        return { ...worker, status: "stopped", inflight: [], retryAtMs: 0 };
      });
      const allStopped = nextWorkers.every((w) => w.status === "stopped");
      return {
        state: {
          ...state,
          status: allStopped ? "stopped" : "draining",
          workers: nextWorkers,
          queue: [],
        },
        actions,
      };
    }

    case "stop": {
      if (state.status === "stopped") return { state, actions };
      for (const job of state.queue) {
        actions.push({
          type: "rejectJob",
          jobId: job.id,
          reason: "unavailable",
          message: "worker closed",
        });
      }
      for (const worker of state.workers) {
        if (worker.status !== "stopped" && worker.status !== "restarting") {
          actions.push({
            type: "terminateWorker",
            slot: worker.slot,
            generation: worker.generation,
          });
        }
        for (const job of worker.inflight) {
          actions.push({
            type: "rejectJob",
            jobId: job.id,
            reason: "unavailable",
            message: "worker closed",
          });
        }
      }
      return {
        state: {
          ...state,
          status: "stopped",
          workers: state.workers.map((w) => ({
            ...w,
            status: "stopped",
            inflight: [],
            retryAtMs: 0,
          })),
          queue: [],
        },
        actions,
      };
    }
  }
}
