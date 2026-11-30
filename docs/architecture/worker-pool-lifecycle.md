# Worker pool lifecycle

The machine service runs `scan`, `ingest`, and transcript `prepare` jobs on Bun
worker threads in one shared pool. The `probe` worker stays a child process
because it runs external commands in a separate process group so it can signal
and clean up the whole group on timeout or cancellation.

## Pool and worker states

The pool holds one explicit state value (`WorkerPoolState` in
`packages/edge-supervisor/src/worker-pool-state.ts`) and updates it through one
pure transition function (`transitionWorkerPool`).

### Pool status

| Status     | Meaning                                                                                                                                                                                         |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `running`  | Accepts jobs, spawns or restarts worker threads up to the restart limit, and dispatches queued work.                                                                                            |
| `draining` | Refuses new jobs, rejects queued jobs that have not started, lets in-flight jobs finish, and stops each worker as it becomes idle.                                                              |
| `stopped`  | Terminal state after `stop`, after `draining` completes, or after the pool exceeds its restart limit. Every worker is terminated and every pending job fails with `WorkerPoolUnavailableError`. |

### Worker slot states

| State        | Meaning                                                                                                                                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `stopped`    | No live thread in this slot. Spawns lazily on the next submitted job.                                                                                        |
| `starting`   | Thread spawned with a fresh monotonic `generation`; waiting for its `ready` message.                                                                         |
| `ready`      | Thread is alive, heartbeating, and has zero in-flight jobs.                                                                                                  |
| `busy`       | Thread has between `1` and `maxInflightPerWorker` in-flight jobs.                                                                                            |
| `draining`   | Pool is draining while this slot still holds in-flight jobs; terminates as soon as `inflight` reaches zero.                                                  |
| `crashed`    | Transient state entered on thread error, unexpected exit, heartbeat expiry, or in-flight deadline expiry before deciding between `restarting` and `stopped`. |
| `restarting` | Waiting for the backoff timer (`retryAtMs`) before spawning a new thread.                                                                                    |

## State transition table

| Current state                              | Event             | Guard                                                                         | Next state                             | Actions                                                                                                                                                                                                                                                       |
| ------------------------------------------ | ----------------- | ----------------------------------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stopped`                                  | `submit`          | `pool.status === "running"` and queue below `maxQueue`                        | `starting`                             | Increment `nextGeneration`, assign `generation`, enqueue job, `spawnWorker(slot, generation)`                                                                                                                                                                 |
| `starting`                                 | `workerReady`     | `event.generation === slot.generation`                                        | `ready` or `busy`                      | Record `lastHeartbeatMs`; if compatible queued jobs exist, dispatch up to `maxInflightPerWorker` via `sendJob` and enter `busy`, else enter `ready`                                                                                                           |
| `starting`                                 | `workerReady`     | `event.generation !== slot.generation`                                        | unchanged                              | Ignore stale ready event                                                                                                                                                                                                                                      |
| `ready`                                    | `submit`          | `pool.status === "running"` and compatible job                                | `busy`                                 | Add job to `inflight`, `sendJob(slot, generation, job)`                                                                                                                                                                                                       |
| `busy`                                     | `submit`          | `inflight.length < maxInflightPerWorker` and compatible job                   | `busy`                                 | Add job to `inflight`, `sendJob(slot, generation, job)`                                                                                                                                                                                                       |
| `busy`                                     | `submit`          | `inflight.length >= maxInflightPerWorker` and `queue.length < maxQueue`       | `busy`                                 | Append job to FIFO `queue`                                                                                                                                                                                                                                    |
| `busy`                                     | `submit`          | `queue.length >= maxQueue`                                                    | unchanged                              | Reject job with `WorkerPoolQueueFullError` (backpressure)                                                                                                                                                                                                     |
| `ready` / `busy`                           | `workerHeartbeat` | `event.generation === slot.generation`                                        | unchanged                              | Update `lastHeartbeatMs`                                                                                                                                                                                                                                      |
| `busy`                                     | `jobCompleted`    | `event.generation === slot.generation` and `jobId` in `inflight`              | `ready` or `busy`                      | Settle job; dispatch next compatible queued job; enter `ready` when `inflight` is empty                                                                                                                                                                       |
| `draining`                                 | `jobCompleted`    | `event.generation === slot.generation` and `jobId` in `inflight`              | `draining` or `stopped`                | Settle job; if `inflight` is empty, enter `stopped` and `terminateWorker(slot, generation)`                                                                                                                                                                   |
| `starting` / `ready` / `busy` / `draining` | `jobCompleted`    | `event.generation !== slot.generation` or unknown `jobId`                     | unchanged                              | Ignore stale completion                                                                                                                                                                                                                                       |
| `busy`                                     | `jobCancelled`    | `jobId` in `inflight`                                                         | `busy` or `ready`                      | Remove from `inflight`, reject job with `WorkerPoolCancelledError`, emit `cancelJob(slot, generation, jobId)`                                                                                                                                                 |
| any                                        | `jobCancelled`    | `jobId` in `queue`                                                            | unchanged                              | Remove from `queue`, reject job with `WorkerPoolCancelledError`                                                                                                                                                                                               |
| `busy`                                     | `jobTimedOut`     | `jobId` in `inflight`                                                         | `crashed` -> `restarting` or `stopped` | Treat thread as wedged; apply crash transition                                                                                                                                                                                                                |
| any                                        | `jobTimedOut`     | `jobId` in `queue`                                                            | unchanged                              | Remove from `queue`, reject job with `WorkerPoolUnavailableError`                                                                                                                                                                                             |
| `starting` / `ready` / `busy` / `draining` | `workerCrashed`   | `event.generation === slot.generation`                                        | `crashed` -> `restarting` or `stopped` | `terminateWorker(slot, generation)`; fail or requeue jobs per ownership rules; update crash window; if `pool.status !== "running"` or crash count >= `maxRestarts`, enter `stopped` (and stop pool on limit); else set `retryAtMs` and emit `scheduleRestart` |
| `restarting`                               | `restartDue`      | `pool.status === "running"` and `nowMs >= retryAtMs` and `queue.length > 0`   | `starting`                             | Increment `nextGeneration`, assign `generation`, `spawnWorker(slot, generation)`                                                                                                                                                                              |
| `restarting`                               | `restartDue`      | `pool.status === "running"` and `nowMs >= retryAtMs` and `queue.length === 0` | `stopped`                              | Stay idle until next `submit`                                                                                                                                                                                                                                 |
| `starting` / `ready` / `restarting`        | `drain`           | `inflight.length === 0`                                                       | `stopped`                              | Pool enters `draining` (or `stopped` if all slots stopped), reject queued jobs, `terminateWorker` if live                                                                                                                                                     |
| `busy`                                     | `drain`           | `inflight.length > 0`                                                         | `draining`                             | Pool enters `draining`, reject queued jobs, wait for in-flight jobs                                                                                                                                                                                           |
| any                                        | `stop`            | none                                                                          | `stopped`                              | Pool enters `stopped`, `terminateWorker` for every live slot, reject all queued and in-flight jobs with `WorkerPoolUnavailableError`                                                                                                                          |

## Restart limit and backoff

- Crash window: `restartWindowMs = 600_000` (10 monotonic minutes).
- Restart limit: `maxRestarts = 3` crashes inside the rolling window.
- Backoff schedule: `[1_000, 5_000, 30_000]` ms (indexed by `min(crashes.length - 1, 2)`).
- Machine suspend wakes (`waking === true`) do not count toward the crash limit.
- When `crashes.length >= maxRestarts`, the pool transitions to `stopped`, fails
  every queued and in-flight job with `WorkerPoolUnavailableError`, and refuses
  further work until the supervisor recreates the pool.

## Job ownership across crashes

- Every worker spawn receives a strictly increasing `generation`. Replies,
  heartbeats, and crashes carrying any other `generation` are ignored.
- **Stateful cursor jobs** (`pinnedGeneration !== undefined`, such as `scan`
  `next`/`close`, `ingest` `next`/`close`, and `prepare` `push`/`seal`/`next`/
  `paths`/`replace`/`images`/`finish`/`close`) belong exclusively to their
  `pinnedGeneration`. If that worker crashes or is not `ready`/`busy`, the job
  fails immediately with `WorkerPoolUnavailableError` and is never re-dispatched
  to a newer worker.
- **In-flight stateless jobs** (`open`, `ping`) that were already sent to a
  crashed worker fail with `WorkerPoolUnavailableError` unless marked
  `retryable: true` with remaining retry budget (`attempts < maxAttempts`), in
  which case they re-enter the front of the queue for dispatch to the restarted
  worker.
- **Queued jobs** that were never sent to the crashed worker (and are not pinned
  to its `generation`) remain in the queue and dispatch when the restarted
  worker becomes `ready`, unless the pool hits its restart limit or the job's
  deadline expires first.

## Backpressure

- Each worker slot runs at most `maxInflightPerWorker` concurrent jobs (default
  `4`).
- The shared queue holds at most `maxQueue` waiting jobs (default `32`).
- Submitting a job when no compatible worker has free capacity and
  `queue.length >= maxQueue` fails immediately with `WorkerPoolQueueFullError`.
- Each queued job keeps its original monotonic deadline; if it expires while
  waiting, it is removed from the queue and fails with
  `WorkerPoolUnavailableError` without touching live workers.
