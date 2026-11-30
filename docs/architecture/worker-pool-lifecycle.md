# Worker pool lifecycle

The daemon runs scan, transcript ingest and transcript preparation in one pool of Bun worker threads. A state machine in `@codecast/edge-supervisor` supervises the pool. Probe stays a small child process with its own process group and its own supervisor.

This document is the specification for the build pass. Sections 1 to 9 give the target behavior. Section 10 lists the code as it is at PR head `97ddf7297` (the census). Section 11 gives the traces observed on that code. Section 12 gives the TLA+ model. Section 13 gives the coverage of each table cell. Section 14 maps each spec-review finding to its resolution. Section 15 lists the open questions.

## 1. Settled decisions

1. **Health.** The daemon persists pool and probe health in its state file and publishes it through `syncHealthFields()`. Web, desktop and mobile show a degraded machine. Recreation, a clean shutdown and a fresh boot clear it. No session gets an error banner.
2. **No fallbacks.** `daemonWorkersEnabled()` is true whenever workers are configured. A separate health read gives the pool state. Every in-process fallback is removed (section 8). Work that needs a worker fails with `WorkerUnavailable`. The watchdog isolates each scan and keeps stale files for the next pass.
3. **Recreation after the restart limit.** The supervisor recreates the pool after a cooldown of 30, 60, 120 and then 300 seconds at most. The step goes back to 30 seconds after 10 minutes of healthy operation. The daemon logs once for each cooldown.
4. **Redaction fails closed.** `startKnownValueRedaction()` runs before the supervisor publishes any host. Every spawn pushes the known-value snapshot and waits for its acknowledgement before the slot becomes ready. Every operation that returns transcript text carries the required redaction version. The worker refuses with `redaction_not_ready` when its snapshot is older or missing. No text passes through unredacted.
5. **Cancel.** Cancel rejects the caller at once. The slot keeps the job's capacity until the worker confirms. A confirmation timeout of 2 seconds, clamped to the deadline, terminates the generation. A cancel closes any cursor that the job opened.
6. **Memory.** Hard byte caps apply to each payload and each result before `postMessage`. A violation fails only that job. A cap applies to the total queued bytes. An idle worker over the heap watermark is recycled. The 16 MiB gate of the worker-load bench (`daemonPhysicalPeakMiB` in [worker-load.ts](../../apps/cli/src/bench/worker-load.ts#L526)) is never raised.
7. **Wake.** A deadline that expires on wake is an uncounted teardown, and the job is still rejected. On wake, the executor refreshes every `lastHeartbeatMs` and holds a grace of at least 3 seconds.
8. **Probe.** Probe has its own degraded state and its own 30-second recreation. It has no in-process fallback.

## 2. Components and writers

Each value has one writer. Every other component sends that writer an event.

| Component                                                | Owns (sole writer)                                                                                                                                                                             | Lifetime        |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| **V**: worker supervisor (daemon, plain TypeScript, CLI) | supervisor state, configure epoch, incarnation counter, generation allocator, cooldown step, cooldown and healthy timers, published hosts, persisted pool health, known-value snapshot version | process         |
| **P**: probe supervisor (daemon, plain TypeScript, CLI)  | probe state, probe host, probe recreation timer, persisted probe health                                                                                                                        | process         |
| **E**: pool executor (`edge-supervisor`, Effect)         | pool and slot state, job registrations, all job timers (deadline, cancel confirm), restart timers, ready timers, heartbeat sweep, wake window, worker handles                                  | one incarnation |
| **W**: worker thread (`daemon-pool.worker.ts`)           | its snapshot and version, its open cursors with their owning job IDs and sequence numbers, its in-flight job abort controllers                                                                 | one generation  |

E processes events one at a time. It commits the result of `transitionWorkerPool` and runs every action of that result before it takes the next event. Callbacks, timers and callers enqueue events. A callback that fires during spawn or send waits until that action ends. No event commits through `Ref.modify` outside that loop. The reducer stays pure; the executor alone performs actions.

The generation allocator is global for the daemon process. V passes it to each incarnation, so a generation never repeats after recreation. Every event and every handle carries `(incarnation, slot, generation)`. A timer event also carries its token. A mismatch on any of these takes the stale row (B11).

Job IDs come from the same allocator scope: `<incarnation>.<sequence>`. The sequence restarts with each incarnation, but the pair is unique.

## 3. Wire protocol between E and W

Both directions send one plain envelope. The body is the structured-clone encoding from `serialize` in `bun:jsc`, sent as a transferred `ArrayBuffer`. The sender encodes before `postMessage`. This gives the byte count for the cap, and a `DataCloneError` surfaces at encode time as a job error. The envelope itself always clones, so `postMessage` cannot throw `DataCloneError`.

| Direction | Message        | Fields                                                                                                                                                  |
| --------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| E → W     | `request`      | `id`, `incarnation`, `generation`, `operation`, `deadlineMs` (remaining monotonic budget), `requiredRedactionVersion` (0 for `ping` and `scan`), `body` |
| E → W     | `cancel`       | `id`                                                                                                                                                    |
| E → W     | `redaction`    | `version`, `body` (the known values)                                                                                                                    |
| W → E     | `ready`        | `generation`                                                                                                                                            |
| W → E     | `heartbeat`    | `heapBytes` (worker VM heap from `bun:jsc`)                                                                                                             |
| W → E     | `redactionAck` | `version`                                                                                                                                               |
| W → E     | `result`       | `id`, `body`                                                                                                                                            |
| W → E     | `error`        | `id`, `code`                                                                                                                                            |
| W → E     | `cancelAck`    | `id`                                                                                                                                                    |
| W → E     | `fatal`        | `reason` (W then closes itself)                                                                                                                         |

Rules:

- W answers each `request` with exactly one `result` or `error`. W answers each `cancel` with exactly one `cancelAck`. It sends the acknowledgement after the job stops, its cleanup ends, and any cursor that the job opened is closed. If the job already finished, W still closes the cursor and acknowledges. Because W posts in order, a `result` for a job always precedes the `cancelAck` for the same job.
- W encodes each result and compares it with the result cap before it posts. Over the cap it sends `error` with `result_too_large`. An encode failure sends `result_not_cloneable`.
- W refuses a request whose `requiredRedactionVersion` is greater than its applied snapshot version, or any text operation when it has no snapshot. The code is `redaction_not_ready`.
- Cursor operations carry `cursor`, `incarnation`, `generation`, `family` and `seq` from the open result. `seq` starts at 1 and increases by one for each `next`. W rejects a mismatch with `cursor_sequence` and an unknown cursor with `cursor_unknown`. The host never fills in a default generation.
- A `messageerror` on either side is a protocol fault. W sends `fatal` and closes. E treats a `messageerror` as a counted crash of that generation (B12).
- Error codes: `operation_failed`, `redaction_not_ready`, `result_too_large`, `result_not_cloneable`, `cursor_sequence`, `cursor_unknown`, `cancelled`. W never answers `busy`. E enforces every per-operation limit before it sends (section 4).

## 4. Limits

One configuration object holds every limit. The host and the worker import the same constants. The table gives the initial values.

| Limit                                               | Value                                          | Enforced by                        |
| --------------------------------------------------- | ---------------------------------------------- | ---------------------------------- |
| Slots (`poolSize`)                                  | 1 in production; the model checks 2            | E                                  |
| In-flight jobs per worker, cancelling jobs included | 4 (`MAX_INFLIGHT`)                             | E                                  |
| Open scan cursors per worker                        | 4                                              | E, before send                     |
| Open ingest cursors and waiters                     | 4 and 32                                       | E, before send                     |
| Preparation sessions                                | 1                                              | E, before send                     |
| Queued jobs                                         | 32 (`MAX_QUEUE`)                               | E (A4)                             |
| Queued payload bytes                                | 32 MiB                                         | E (A4)                             |
| Payload bytes per request                           | 16 MiB (`MAX_FRAME_BYTES`)                     | caller side encode (A0)            |
| Result bytes per job                                | 16 MiB                                         | W, then E again (D3)               |
| Redaction snapshot bytes                            | 4 MiB                                          | V; over the cap is a start failure |
| Job deadline                                        | 1 to 60 000 ms, integer                        | caller side (A0)                   |
| Heartbeat interval and expiry                       | 1 s and 8 s                                    | W and E                            |
| Ready timeout (spawn to snapshot acknowledgement)   | 10 s                                           | E (B10)                            |
| Wake grace                                          | max(3 s, 2 × heartbeat interval)               | E (B9)                             |
| Cancel confirmation                                 | min(2 s, time to deadline)                     | E (D7)                             |
| Restart backoff                                     | 1 s, then 5 s                                  | E (C1)                             |
| Restart limit                                       | 3 counted teardowns in 10 min                  | E (C3)                             |
| Cooldown                                            | 30, 60, 120, 300 s; reset after 10 min healthy | V (S4, S8)                         |
| Probe recreation                                    | 30 s                                           | P                                  |
| Idle recycle watermark                              | worker heap over 64 MiB while idle             | E (B6)                             |

Retries of sent jobs are removed. `retryable` and `maxAttempts` leave `WorkerPoolSubmitInput`. The caller owns any retry. This removes the retry ordering and queue overflow that section 11 shows.

## 5. Supervisor states (V)

Columns: **U** unconfigured, **St** starting, **A** active, **C** cooldown, **Rc** recreating, **Z** closed. Each cell is **next · action**. `=` keeps the state. The writer of every cell is V.

| ID and event                                       | U                                                                                    | St                                                                                                | A                                                                                                                                    | C                                                                       | Rc                                                     | Z                                  |
| -------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- | ------------------------------------------------------ | ---------------------------------- |
| S1 `configureDaemonWorkers()`                      | St · epoch+1, wait for redaction version ≥ 1, start probe and incarnation, ping both | St · epoch+1, stop the pending start, start again                                                 | St · epoch+1, stop the incarnation, start again                                                                                      | St · epoch+1, disarm cooldown, start again                              | St · epoch+1, stop the pending start, start again      | = · reject: closing                |
| S2 start succeeded, current epoch                  | = · stale: stop the returned hosts                                                   | A · publish hosts, write health `ok`, arm healthy timer                                           | = · stale: stop the returned hosts                                                                                                   | = · stale: stop the returned hosts                                      | = · stale: stop the returned hosts                     | = · stale: stop the returned hosts |
| S3 start failed, current epoch                     | = · ignore                                                                           | C · stop partial hosts, health `degraded` `worker_pool_start_failed`, arm cooldown step, log once | = · ignore                                                                                                                           | = · ignore                                                              | = · ignore                                             | = · ignore                         |
| S4 pool fault (restart limit), current incarnation | = · ignore                                                                           | = · ignore                                                                                        | C · step+1 (max 300 s), health `degraded` `worker_pool_restart_limit` with `retryAtMs`, disarm healthy timer, arm cooldown, log once | = · ignore                                                              | = · ignore                                             | = · ignore                         |
| S5 cooldown timer, current token                   | = · ignore                                                                           | = · ignore                                                                                        | = · ignore                                                                                                                           | Rc · incarnation+1, start the pool with the global generation allocator | = · ignore                                             | = · ignore                         |
| S6 recreation succeeded, current incarnation       | = · stale: stop it                                                                   | = · stale: stop it                                                                                | = · stale: stop it                                                                                                                   | = · stale: stop it                                                      | A · publish, health `ok`, arm healthy timer            | = · stop the returned pool         |
| S7 recreation failed, current incarnation          | = · ignore                                                                           | = · ignore                                                                                        | = · ignore                                                                                                                           | = · ignore                                                              | C · step+1, health `retryAtMs`, arm cooldown, log once | = · ignore                         |
| S8 healthy timer (10 min in A), current token      | = · ignore                                                                           | = · ignore                                                                                        | = · step reset to 30 s                                                                                                               | = · ignore                                                              | = · ignore                                             | = · ignore                         |
| S9 `closeDaemonWorkers()` (shutdown)               | Z · nothing to stop                                                                  | Z · epoch+1, stop the pending start                                                               | Z · epoch+1, stop the incarnation, clear health                                                                                      | Z · epoch+1, disarm cooldown, clear health                              | Z · epoch+1, stop the pending start, clear health      | = · return the same close promise  |
| S10 `process.on("exit")`                           | Z · nothing                                                                          | Z · terminate every handle synchronously                                                          | Z · terminate every worker and kill the probe group synchronously                                                                    | Z · same                                                                | Z · same                                               | = · same, idempotent               |
| S11 host request                                   | = · reject `WorkerUnavailable`                                                       | = · reject `WorkerUnavailable`                                                                    | = · route to E                                                                                                                       | = · reject `WorkerUnavailable` with `retryAtMs`                         | = · reject `WorkerUnavailable`                         | = · reject `WorkerUnavailable`     |
| S12 known-value rebuild changed the values         | = · version+1                                                                        | = · version+1; the start waits for it                                                             | = · version+1, send A9 to E                                                                                                          | = · version+1                                                           | = · version+1; the new pool gets it                    | = · ignore                         |
| S13 stale event (old epoch, incarnation or token)  | = · ignore, stop any resource it carries                                             | same                                                                                              | same                                                                                                                                 | same                                                                    | same                                                   | same                               |

Notes:

- Boot order changes: `startKnownValueRedaction()` runs before `configureDaemonWorkers()` (today the order is reversed, [daemon.ts:37791](../../apps/cli/src/daemon.ts#L37791) and [:37830](../../apps/cli/src/daemon.ts#L37830)). S1 waits for the first snapshot version, so no host is published without a snapshot.
- The version in S12 increments only when the matcher content changes. The 60-second rebuild tick with no change does not increment it.
- The epoch fences every continuation of an asynchronous start. A continuation that sees a newer epoch takes S13. This removes the race in which a close during configuration is undone.
- `daemonWorkersEnabled()` returns true from S1 to S9. The health read `daemonWorkerHealth()` returns the V state, code and `retryAtMs`.
- S10 makes no await and writes no file. A fresh boot clears the persisted health (S1 writes `starting`).

## 6. Probe supervisor states (P)

Columns: **U**, **St**, **A**, **Dg** degraded, **Rc** recreating, **Z**. The writer of every cell is P. The fault source is `WorkerHost` reaching its own restart limit, or a spawn that fails at once.

| ID and event                                   | U                              | St                               | A                                                                           | Dg                             | Rc                       | Z                 |
| ---------------------------------------------- | ------------------------------ | -------------------------------- | --------------------------------------------------------------------------- | ------------------------------ | ------------------------ | ----------------- |
| P1 start                                       | St · create host, ping         | = · ignore                       | = · ignore                                                                  | = · ignore                     | = · ignore               | = · ignore        |
| P2 ping or recreation succeeded, current token | = · ignore                     | A · health `ok`                  | = · ignore                                                                  | = · ignore                     | A · health `ok`          | = · stop the host |
| P3 start or recreation failed, current token   | = · ignore                     | Dg · health `degraded`, arm 30 s | = · ignore                                                                  | = · ignore                     | Dg · arm 30 s            | = · ignore        |
| P4 host fault                                  | = · ignore                     | Dg · stop host, arm 30 s         | Dg · stop host, health `degraded` `probe_restart_limit`, arm 30 s, log once | = · ignore                     | Dg · stop host, arm 30 s | = · ignore        |
| P5 recreation timer, current token             | = · ignore                     | = · ignore                       | = · ignore                                                                  | Rc · create a new host, ping   | = · ignore               | = · ignore        |
| P6 close                                       | Z                              | Z · stop host                    | Z · stop host, clear health                                                 | Z · disarm timer, clear health | Z · stop host            | = · ignore        |
| P7 probe request                               | = · reject `WorkerUnavailable` | = · reject                       | = · route to the host                                                       | = · reject with `retryAtMs`    | = · reject               | = · reject        |

A probe that passes its own deadline kills only its own child process. The probe runtime does not kill its own process group for one slow probe, and that case does not count as a crash.

## 7. Pool and slot states (E)

### Columns and notation

A column is **pool status / slot status**. Pool: **N** new, **R** running, **D** draining, **S** stopped. Slot: **I** stopped, **S** starting (spawned, waiting for `ready`), **Y** syncing (snapshot pushed, waiting for its acknowledgement), **R** ready (no owned job), **B** busy (one or more owned jobs, cancelling jobs included), **X** restarting (owns one restart timer), **D** draining (owns jobs while the pool drains).

| Pool | Valid slot states |
| ---- | ----------------- |
| N    | I                 |
| R    | I, S, Y, R, B, X  |
| D    | I, D              |
| S    | I                 |

Each cell is **next · action**. The writer of every cell is E. `=` keeps the state, and `ign` writes nothing. A cell that names another row (`→ C1`) applies that row. Pool events (A0, A1, A6 to A9, D6, D9) apply once to the pool and once to each slot in its column. Slot events apply to the addressed slot. A cancel or a deadline applies to the owner of the job, or to the queue.

Slot selection for submit: a pinned job selects its exact `(incarnation, generation)`. An unpinned job selects a ready or busy slot with capacity whose acknowledged redaction version is at least the job's version, in slot order. When there is none, E queues the job and spawns the first stopped slot if no slot is starting or syncing.

### A. Caller and administrative events

| ID and event                                                                                                  | N/I                          | R/I                       | R/S                                  | R/Y                                  | R/R                                           | R/B                                                   | R/X                                       | D/I                       | D/D                                  | S/I                      |
| ------------------------------------------------------------------------------------------------------------- | ---------------------------- | ------------------------- | ------------------------------------ | ------------------------------------ | --------------------------------------------- | ----------------------------------------------------- | ----------------------------------------- | ------------------------- | ------------------------------------ | ------------------------ |
| A0 caller-side refusal: invalid deadline, signal already aborted, payload over the cap, payload not cloneable | = · no event; caller rejects | = · same                  | = · same                             | = · same                             | = · same                                      | = · same                                              | = · same                                  | = · same                  | = · same                             | = · same                 |
| A1 start                                                                                                      | R/I · reset counters         | = · ign                   | = · ign                              | = · ign                              | = · ign                                       | = · ign                                               | = · ign                                   | = · ign                   | = · ign                              | = · ign                  |
| A2 submit, dispatch now                                                                                       | = · reject `unavailable`     | = · not selected          | = · not selected                     | = · not selected                     | R/B · send                                    | = · send                                              | = · not selected                          | = · reject `unavailable`  | = · reject `unavailable`             | = · reject `unavailable` |
| A3 submit, must wait, queue has room                                                                          | = · reject `unavailable`     | R/S · queue, spawn        | = · queue                            | = · queue                            | = · queue (version or pin needs another slot) | = · queue                                             | = · queue                                 | = · reject `unavailable`  | = · reject `unavailable`             | = · reject `unavailable` |
| A4 submit, must wait, queue full by count or bytes                                                            | = · reject `unavailable`     | = · reject `queue_full`   | = · reject `queue_full`              | = · reject `queue_full`              | = · reject `queue_full`                       | = · reject `queue_full`                               | = · reject `queue_full`                   | = · reject `unavailable`  | = · reject `unavailable`             | = · reject `unavailable` |
| A5 submit, pin dead, absent, wrong family or not ready                                                        | = · reject `unavailable`     | = · reject `unavailable`  | = · reject `unavailable`             | = · reject `unavailable`             | = · reject `unavailable`                      | = · reject `unavailable`                              | = · reject `unavailable`                  | = · reject `unavailable`  | = · reject `unavailable`             | = · reject `unavailable` |
| A6 submit, deadline already past at admission                                                                 | = · reject `unavailable`     | = · reject `deadline`     | = · reject `deadline`                | = · reject `deadline`                | = · reject `deadline`                         | = · reject `deadline`                                 | = · reject `deadline`                     | = · reject `unavailable`  | = · reject `unavailable`             | = · reject `unavailable` |
| A7 drain                                                                                                      | S/I · settle drain waiter    | D/I or S/I · reject queue | D/I or S/I · reject queue, terminate | D/I or S/I · reject queue, terminate | D/I or S/I · reject queue, terminate          | D/D · reject queue, keep owned jobs and their timers  | D/I or S/I · reject queue, disarm restart | = · join the drain waiter | = · join the drain waiter            | = · settle drain waiter  |
| A8 stop                                                                                                       | S/I · close                  | S/I · reject queue, close | S/I · reject all, terminate, close   | S/I · reject all, terminate, close   | S/I · reject all, terminate, close            | S/I · reject all, disarm job timers, terminate, close | S/I · reject all, disarm restart, close   | S/I · close               | S/I · reject owned, terminate, close | = · ign                  |
| A9 redaction version v+1                                                                                      | = · record v+1               | = · record v+1            | = · record v+1; B2 pushes it         | = · push v+1                         | = · push v+1                                  | = · push v+1                                          | = · record v+1                            | = · record v+1            | = · push v+1                         | = · ign                  |

Rules:

- Precedence in a running pool: A6, then A5, then A2 to A4. In any other pool status, the reject applies first.
- "Reject all" rejects queued and owned jobs with `unavailable` and the message `worker closed`. Callers of a cancelling job were already rejected, so A8 only releases those jobs.
- `drain()` resolves when the pool reaches S, not when the drain event commits. A8 also resolves it. A draining slot keeps its jobs' deadlines and confirmation timers, so drain ends within 60 s plus 2 s.
- A3 in R/X is the target behavior. Today a submit while every slot restarts is rejected (section 11).

### B. Worker lifecycle events

| ID and event                                      | N/I                                    | R/I                  | R/S                                        | R/Y                                               | R/R                               | R/B                               | R/X                  | D/I                  | D/D                           | S/I      |
| ------------------------------------------------- | -------------------------------------- | -------------------- | ------------------------------------------ | ------------------------------------------------- | --------------------------------- | --------------------------------- | -------------------- | -------------------- | ----------------------------- | -------- |
| B1 spawn threw                                    | = · ign                                | = · ign              | → C1                                       | = · ign                                           | = · ign                           | = · ign                           | = · ign              | = · ign              | = · ign                       | = · ign  |
| B2 `ready`, current generation                    | = · ign                                | = · ign              | R/Y · push snapshot at the current version | = · ign duplicate                                 | = · ign duplicate                 | = · ign duplicate                 | = · ign              | = · ign              | = · ign duplicate             | = · ign  |
| B3 `redactionAck`, version ≥ desired              | = · ign                                | = · ign              | = · ign                                    | R/R or R/B · record, disarm ready timer, dispatch | = · record, dispatch waiting jobs | = · record, dispatch waiting jobs | = · ign              | = · ign              | = · record                    | = · ign  |
| B4 `redactionAck`, version < desired              | = · ign                                | = · ign              | = · ign                                    | = · record, stay syncing                          | = · record                        | = · record                        | = · ign              | = · ign              | = · record                    | = · ign  |
| B5 `heartbeat`, current generation                | = · ign                                | = · ign              | = · refresh                                | = · refresh                                       | = · refresh, check watermark      | = · refresh, check watermark      | = · ign              | = · ign              | = · refresh                   | = · ign  |
| B6 heap over the watermark                        | = · ign                                | = · ign              | = · ign                                    | = · ign                                           | R/I · terminate, uncounted        | = · mark for recycle on idle      | = · ign              | = · ign              | = · ign                       | = · ign  |
| B7 sweep, heartbeat fresh                         | = · ign                                | = · ign              | = · ign                                    | = · ign                                           | = · ign                           | = · ign                           | = · ign              | = · ign              | = · ign                       | = · ign  |
| B8 sweep, heartbeat expired, awake                | = · ign                                | = · ign              | → C1                                       | → C1                                              | → C1                              | → C1                              | = · ign              | = · ign              | → C1                          | = · ign  |
| B9 wake detected                                  | = · ign                                | = · open wake window | = · refresh heartbeat, open wake window    | = · same                                          | = · same                          | = · same                          | = · open wake window | = · open wake window | = · refresh, open wake window | = · ign  |
| B10 ready timeout                                 | = · ign                                | = · ign              | → C1 awake, → C2 waking                    | → C1 awake, → C2 waking                           | = · ign                           | = · ign                           | = · ign              | = · ign              | = · ign                       | = · ign  |
| B11 stale identity or token                       | = · ign; terminate a handle it carries | = · same             | = · same                                   | = · same                                          | = · same                          | = · same                          | = · same             | = · same             | = · same                      | = · same |
| B12 `messageerror` or `fatal`, current generation | = · ign                                | = · ign              | → C1                                       | → C1                                              | → C1                              | → C1                              | = · ign              | = · ign              | → C1                          | = · ign  |

Wake detection: the sweep compares wall and monotonic time (`sawSuspend`), and it also treats a gap between two sweeps of more than 3 sweep intervals as a wake (App Nap delays timers without a wall jump). The wake window lasts the wake grace from section 4. During it, B8 does not fire, and C1 becomes C2. E owns the clocks; the host has no `instance`, `wall`, `mono` or `wakeUntil` fields.

### C. Teardown and restart

| ID and event                                                            | N/I     | R/I     | R/S                                        | R/Y                                 | R/R                                   | R/B                                                    | R/X                                                  | D/I     | D/D                                                 | S/I     |
| ----------------------------------------------------------------------- | ------- | ------- | ------------------------------------------ | ----------------------------------- | ------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------- | ------- | --------------------------------------------------- | ------- |
| C1 `error` or `close` of the current generation, awake, below the limit | = · ign | = · ign | R/X · terminate, count, arm backoff        | R/X · terminate, count, arm backoff | R/X · same                            | R/X · terminate, settle owned jobs, count, arm backoff | = · ign                                              | = · ign | D/I or S/I · terminate, settle owned jobs, no count | = · ign |
| C2 uncounted teardown: any C1 cause while waking, or a recycle          | = · ign | = · ign | R/X · terminate, restart at once           | R/X · same                          | R/X, or R/I for a recycle · terminate | R/X · terminate, settle owned jobs, restart at once    | = · ign                                              | = · ign | D/I or S/I · terminate, settle owned jobs           | = · ign |
| C3 a counted teardown reaches the limit                                 | = · ign | = · ign | S/I · close the pool, send pool fault to V | S/I · same                          | S/I · same                            | S/I · same                                             | S/I · same                                           | = · ign | → C1 (drain never counts)                           | = · ign |
| C4 restart timer, current token, early                                  | = · ign | = · ign | = · ign                                    | = · ign                             | = · ign                               | = · ign                                                | = · rearm for the remaining time                     | = · ign | = · ign                                             | = · ign |
| C5 restart timer, current token, due                                    | = · ign | = · ign | = · ign                                    | = · ign                             | = · ign                               | = · ign                                                | R/S · spawn a new generation if work waits, else R/I | = · ign | = · ign                                             | = · ign |
| C6 `postMessage` threw                                                  | = · ign | = · ign | = · ign                                    | → C1                                | → C1                                  | → C1                                                   | = · ign                                              | = · ign | → C1                                                | = · ign |

Settling owned jobs in a teardown:

- A sent job is rejected `unavailable`, except a job whose deadline caused the teardown. That job was already rejected `deadline` by D10 or D11, so it settles once.
- A cancelling job is released. Its caller was rejected at the cancel.
- A queued unpinned job keeps its place and its deadline. A queued job pinned to the dead generation is rejected `unavailable`. Today a crash also rejects unpinned queued jobs when no other slot is live (section 11); the target keeps them.
- C3 terminates every live generation, rejects every queued and owned job, disarms every timer and closes the incarnation. V then takes S4.
- C6 can no longer come from `DataCloneError`, because bodies are encoded before send (A0). Any throw is a transport fault.

### D. Job events

| ID and event                                                | N/I     | R/I                                                                                              | R/S      | R/Y      | R/R      | R/B                                                                                       | R/X      | D/I     | D/D                                                           | S/I     |
| ----------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------ | -------- | -------- | -------- | ----------------------------------------------------------------------------------------- | -------- | ------- | ------------------------------------------------------------- | ------- |
| D1 `result`, owner, not cancelling, within the cap          | = · ign | = · ign                                                                                          | = · ign  | = · ign  | = · ign  | R/R or R/B · resolve, release, dispatch; R/I if marked for recycle                        | = · ign  | = · ign | D/D, D/I or S/I · resolve, release, terminate on the last job | = · ign |
| D2 `error` from W                                           | = · ign | = · ign                                                                                          | = · ign  | = · ign  | = · ign  | R/R or R/B · reject with the code, release, dispatch                                      | = · ign  | = · ign | D/D, D/I or S/I · reject with the code, release               | = · ign |
| D3 `result` over the cap or not decodable at E              | = · ign | = · ign                                                                                          | = · ign  | = · ign  | = · ign  | R/R or R/B · reject `result_too_large`, release                                           | = · ign  | = · ign | D/D, D/I or S/I · same                                        | = · ign |
| D4 `result` or `error` while cancelling                     | = · ign | = · ign                                                                                          | = · ign  | = · ign  | = · ign  | = · discard, keep capacity                                                                | = · ign  | = · ign | = · discard, keep capacity                                    | = · ign |
| D5 `cancelAck`, owner, cancelling                           | = · ign | = · ign                                                                                          | = · ign  | = · ign  | = · ign  | R/R or R/B · release, disarm confirmation, dispatch                                       | = · ign  | = · ign | D/D, D/I or S/I · release, terminate on the last job          | = · ign |
| D6 cancel, job queued                                       | = · ign | = · remove, reject `cancelled`                                                                   | = · same | = · same | = · same | = · same                                                                                  | = · same | = · ign | = · ign                                                       | = · ign |
| D7 cancel, job sent                                         | = · ign | = · ign                                                                                          | = · ign  | = · ign  | = · ign  | = · reject `cancelled`, mark cancelling, send `cancel`, disarm deadline, arm confirmation | = · ign  | = · ign | = · same as R/B                                               | = · ign |
| D8 cancel, job cancelling or settled                        | = · ign | = · ign                                                                                          | = · ign  | = · ign  | = · ign  | = · ign                                                                                   | = · ign  | = · ign | = · ign                                                       | = · ign |
| D9 deadline, job queued                                     | = · ign | = · remove, reject `deadline`, or `redaction_not_ready` if it waited only for an acknowledgement | = · same | = · same | = · same | = · same                                                                                  | = · same | = · ign | = · ign                                                       | = · ign |
| D10 deadline, job sent, awake                               | = · ign | = · ign                                                                                          | = · ign  | = · ign  | = · ign  | reject `deadline`, then → C1 or C3                                                        | = · ign  | = · ign | reject `deadline`, then → C1                                  | = · ign |
| D11 deadline, job sent, waking                              | = · ign | = · ign                                                                                          | = · ign  | = · ign  | = · ign  | reject `deadline`, then → C2                                                              | = · ign  | = · ign | reject `deadline`, then → C2                                  | = · ign |
| D12 confirmation timeout, awake                             | = · ign | = · ign                                                                                          | = · ign  | = · ign  | = · ign  | → C1 or C3                                                                                | = · ign  | = · ign | → C1                                                          | = · ign |
| D13 confirmation timeout, waking                            | = · ign | = · ign                                                                                          | = · ign  | = · ign  | = · ign  | → C2                                                                                      | = · ign  | = · ign | → C2                                                          | = · ign |
| D14 result, acknowledgement or timer with an unknown job ID | = · ign | = · ign                                                                                          | = · ign  | = · ign  | = · ign  | = · ign                                                                                   | = · ign  | = · ign | = · ign                                                       | = · ign |

Rules:

- Settlement disarms the job's timer from outside that timer. A timer callback never interrupts itself. Today the deadline fiber interrupts itself and the caller never settles (section 11).
- Release removes the job from its owner. Capacity counts sent and cancelling jobs. Release happens only on D1 to D3, D5 or a teardown, so it is deterministic.
- The confirmation timer is `min(2 000 ms, deadlineMs − now)`. A cancel at or after the deadline takes D10 or D11 instead.
- The caller's abort signal enqueues D6 or D7. A signal that is already aborted is A0.

## 8. Redaction snapshot

- V owns the snapshot (the known values) and its version. `KnownValueStore.rebuild()` raises the version when the matcher content changes (S12). The rebuild sites are listed in section 10.
- E keeps, for each slot, `desiredRedactionVersion` (the pool version when E last pushed) and `ackedRedactionVersion` (the last acknowledgement). B2 pushes, A9 pushes again, B3 and B4 record.
- A job of an operation that returns transcript text (`ingest`, `ingestDirect`, `prepare`, `prepareBatch`, `messagesSdk`, `payloadCodec`) carries the pool version at admission. E dispatches it only to a slot whose acknowledged version is at least that. It waits in the queue within its deadline, and then fails `redaction_not_ready` (D9).
- W installs the snapshot in its own copy of `known-value-redaction.ts` and checks the version on each request. The check is the fail-closed layer. The host wait is for progress.
- The main loop no longer skips redaction because workers are on. The `redactInLoop = !daemonWorkersEnabled()` branch ([daemon.ts:11577](../../apps/cli/src/daemon.ts#L11577)) goes away: every text path redacts in the worker under the fence above.
- A guard test walks the worker import graph and fails when an operation reaches `redactSecrets` but is missing from the redacting set.

## 9. Health and memory

### Health publication

| Layer                                                                                                          | Change                                                                                                                                                                                          |
| -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| State file (`~/.codecast/daemon.state`, `STATE_FILE` in `daemon.ts`; the review called it `daemon-state.json`) | add `workerHealth: { pool, probe }`, each `{ status: "starting" \| "ok" \| "degraded", code?, sinceMs, retryAtMs?, incarnation?, crashes? }`; V and P are the writers through `saveDaemonState` |
| `syncHealthFields()`                                                                                           | add `worker_pool_status`, `worker_pool_code`, `worker_pool_retry_at`, `probe_status`, `probe_code`, `probe_retry_at`                                                                            |
| Convex `/cli/heartbeat`, `daemonHeartbeat`, machine roster                                                     | forward and store the six fields on the device row, and return them in the roster                                                                                                               |
| `useDaemonHealth` (web and desktop)                                                                            | add the six fields to `ROSTER_SIG_FIELDS`; `computeDaemonHealth` returns `degraded` with the code and `retryAtMs`                                                                               |
| Mobile                                                                                                         | no `useDaemonHealth` exists in the phone app; the build adds the same machine health to the native machine screen                                                                               |
| `cast health`                                                                                                  | print the pool and probe rows from the state file                                                                                                                                               |
| `cast doctor`                                                                                                  | one check that fails on `degraded` and names the code and the retry time                                                                                                                        |

Writes happen on S2, S3, S4, S6, S7, S9 and on P2 to P6. A fresh boot writes `starting`. No per-session banner reads these fields.

### Memory

- Every payload and result is encoded once, measured, and transferred. Nothing is cloned twice.
- E admits a job only if the queued bytes stay under the cap (A4).
- A job that runs a worker out of memory ends in one of two ways. If the JavaScript engine throws inside the job, W answers `error` (D2). If the thread dies, its `close` takes C1 and the owned jobs fail `unavailable`. If the whole process dies, the daemon restarts and a fresh boot clears the health. The byte caps bound the memory of one job, and the restart limit bounds a repeated fault.
- The spec does not depend on `resourceLimits` for a `Worker`.
- B6 recycles an idle worker whose heap passes the watermark. A busy worker is marked and recycled at its next idle release.

### Removed fallbacks

| Path                                                                                                               | Fallback that goes away                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/cli/src/workers/scanClient.ts`                                                                               | `scanCanFallback`                                                                                                                                                                              |
| `apps/cli/src/fsWalk.ts`                                                                                           | the in-process walks when the scan host is missing or fails                                                                                                                                    |
| `apps/cli/src/capabilities/inventory.ts` and `apps/cli/src/capabilities/manifests.ts`                              | the local reads after a scan failure                                                                                                                                                           |
| `apps/cli/src/workers/bridge.ts`                                                                                   | both in-process branches of `routeProbe`, and the platform switch that turns workers off                                                                                                       |
| `apps/cli/src/workers/ingest-client.ts`                                                                            | the in-process `readIngestJob` when the host is missing                                                                                                                                        |
| `apps/cli/src/workers/prepared-sync.ts` and `apps/cli/src/syncService.ts`                                          | `prepareMessagesLocally` after `tryPrepareMessagesInWorker` returns false                                                                                                                      |
| `apps/cli/src/daemon.ts`                                                                                           | `redactInLoop`, the `!daemonWorkersEnabled()` else branches (roots, session file index, recent scan, Cursor workspace, Cursor max row ID), and "continuing without them" after a start failure |
| `apps/cli/src/session-process-host.ts`, `apps/cli/src/cursorWatcher.ts`, `apps/cli/src/terminal/terminalServer.ts` | their in-process scan branches                                                                                                                                                                 |

The watchdog runs each finder in its own `try`. A `WorkerUnavailable` from one finder keeps that finder's stale files for the next pass, and the other finders' files still sync in the same cycle.

## 10. Census of the code at `97ddf7297`

### Shared pool (`edge-supervisor`)

| Value            | Writers                                                                                                                                                                                                                                       | Defect                                                                                                                                                                              |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pool state       | `stateRef` ([worker-pool.ts:134](../../packages/edge-supervisor/src/worker-pool.ts#L134)); committed by `Ref.modify` in `applyEvent` (:161); the reducer [transitionWorkerPool](../../packages/edge-supervisor/src/worker-pool-state.ts#L268) | Each callback forks its own fiber (`runFork`, :172-240), so a result and a crash from one thread can commit in either order, and actions of two events interleave                   |
| `pending`        | `submit` inserts (:395) and writes `timerFiber` (:409); `settlePending` deletes (:145)                                                                                                                                                        | The deadline fiber settles through `settlePending`, which interrupts that same fiber, so the caller never settles; `submit` is interruptible between registration and `onInterrupt` |
| `handles`        | `spawnWorker` inserts after spawn returns (:242); `terminateWorker` deletes (:261)                                                                                                                                                            | A stop committed during spawn emits its terminate before the insert, so the returned handle leaks                                                                                   |
| `sequence`       | `++` in submit (:389)                                                                                                                                                                                                                         | Per incarnation; job IDs repeat after a new pool                                                                                                                                    |
| Heartbeat sweep  | forked loop (:342-371)                                                                                                                                                                                                                        | Skips while `isWaking()`; does not refresh heartbeats on wake                                                                                                                       |
| Finalizer        | `Scope.addFinalizer` applies `stop` (:373)                                                                                                                                                                                                    | Runs the reducer outside an ordered executor                                                                                                                                        |
| `nextGeneration` | initial 1 ([worker-pool-state.ts:43](../../packages/edge-supervisor/src/worker-pool-state.ts#L43))                                                                                                                                            | Restarts at 1 for each pool                                                                                                                                                         |
| Facade           | `lifetime` and cached `closing` ([worker-pool-facade.ts:93](../../packages/edge-supervisor/src/worker-pool-facade.ts#L93))                                                                                                                    | A call after close throws "All fibers interrupted without error", which maps to `WorkerUnavailable`, not `cancelled`; `startWorkerPool` never receives a signal                     |

### CLI host and worker thread

| Value                                 | Writers                                                                                                                           | Defect                                                                                                 |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `currentGeneration`                   | spawn callback ([daemon-pool-worker-host.ts:128](../../apps/cli/src/daemon-pool-worker-host.ts#L128)) and request result (:247)   | Two writers; a cursor request pins the current generation, not the one its cursor opened on            |
| `closed`, `pendingCount`              | :91, :258; :233, :252                                                                                                             | `closed` stays false after the pool stops itself; `state` reports `disabled: false` and the daemon pid |
| `wall`, `mono`, `wakeUntil`           | :94-96, written in `isWaking` (:104-114)                                                                                          | Sampled only when the pool calls it; a 1 s window                                                      |
| `instance`                            | local, assigned after `startWorkerPool` resolves (:171)                                                                           | Closures read it; a spawn before :171 loses its generation                                             |
| Pool config                           | `maxInflightPerWorker: 8`, `maxQueue: 64` (:117-119)                                                                              | The worker allows 4 scans; the generic default is 4 and 32                                             |
| Worker module promises                | `??=` imports ([daemon-pool.worker.ts:63-103](../../apps/cli/src/daemon-pool.worker.ts#L63))                                      | A rejected import stays cached                                                                         |
| `scans` and `scan.busy`, `scan.timer` | :105, :183, :193, :200-213                                                                                                        | The open limit is checked before an await; a full map answers `busy`; a 30 s idle timer drops cursors  |
| `onmessage`                           | :220                                                                                                                              | Ignores `cancel`; no deadline reaches the worker; payloads are not validated                           |
| `heartbeatTimer`, `idleGcTimer`       | :132, :117                                                                                                                        | Synchronous work over 8 s misses heartbeats; a full `Bun.gc(true)` after each idle                     |
| Known-value matcher in the worker     | `active` is null in the worker module instance ([known-value-redaction.ts:414](../../apps/cli/src/known-value-redaction.ts#L414)) | Redaction by known value is a no-op on the thread-pool path                                            |

### Bridge, clients and probe

| Value                                   | Writers                                                                                                                              | Defect                                                                                                                                                |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `probe`, `scan`, `ingest`, `sharedPool` | `configureDaemonWorkers` ([bridge.ts:58](../../apps/cli/src/workers/bridge.ts#L58)); `closeDaemonWorkers` (:95)                      | Set after two awaits; a close in between is undone; `daemonWorkersEnabled()` is true before the pool exists and stays true after a pool start failure |
| `runtime`                               | :69                                                                                                                                  | Never cleared                                                                                                                                         |
| Kind host `close()`                     | closes the shared pool for both kinds                                                                                                | Closing `scanWorkerHost()` closes ingest too                                                                                                          |
| Ingest client                           | `activeIngestCursors`, waiters, reservations, `echoAwaited` ([ingest-client.ts:37](../../apps/cli/src/workers/ingest-client.ts#L37)) | Limits 4 and 32, 30 or 36 reservations; `echoAwaited` is never swept; no fallback on the pool path                                                    |
| Scan client                             | none ([scanClient.ts](../../apps/cli/src/workers/scanClient.ts))                                                                     | `scanCanFallback` accepts any `WorkerUnavailable`, `busy` and `operation_failed`                                                                      |
| Preparation client                      | `occupied` and session fields ([preparationClient.ts:26](../../apps/cli/src/workers/preparationClient.ts#L26))                       | One session; no production caller                                                                                                                     |
| `WorkerHost` (probe)                    | `generation` written by `start()` and by `fail()` ([host.ts:173](../../apps/cli/src/workers/host.ts#L173), :273); `disabled` (:293)  | Two generation writers; `disabled` is permanent; the frame deadline uses the wall clock                                                               |
| Probe runtime                           | `inflight`, `seen`, timers ([probe-runtime.ts:229](../../apps/cli/src/workers/probe-runtime.ts#L229))                                | A slow probe kills the whole probe process group, which counts as a crash; constants duplicate `protocol.ts`                                          |
| `MAX_FRAME_BYTES`                       | [protocol.ts:22](../../apps/cli/src/workers/protocol.ts#L22)                                                                         | The thread-pool path never applies it                                                                                                                 |

### Daemon

| Site                 | Today                                                                                                                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Boot                 | `configureDaemonWorkers()` runs unawaited ([daemon.ts:37791](../../apps/cli/src/daemon.ts#L37791)) before `startKnownValueRedaction()` (:37830); a failure is only logged                   |
| Shutdown             | `process.on("exit")` calls `closeDaemonWorkers()`, whose pool close is asynchronous (:37586); `runShutdown` closes first (:37889)                                                           |
| Watchdog             | the stale finders run in one `try` (:37297-37311); a `WorkerUnavailable` from the Cursor finder (:35530) aborts the cycle (:37435), so the Claude and Codex files found earlier do not sync |
| Health               | `syncHealthFields()` (:6097) carries no worker field; `daemon.state` has none; Convex, `useDaemonHealth`, `cast health` and `cast doctor` show none                                         |
| Known-value rebuilds | `start()`, the 60 s tick, `refreshDirs()`, `trackCwd()`, `refreshVault()` and the file watch callback ([known-value-redaction.ts:666](../../apps/cli/src/known-value-redaction.ts#L666))    |

## 11. Observed traces

Two committed test files drive the code at `97ddf7297` and assert what it does today. Every test passes today. The build pass replaces each "observed" assertion with the target row named beside it.

- [worker-pool-trace.test.ts](../../packages/edge-supervisor/test/worker-pool-trace.test.ts) drives the reducer and the executor with scripted workers and `TestClock`.
- [daemon-pool-worker-host-trace.test.ts](../../apps/cli/src/daemon-pool-worker-host-trace.test.ts) drives a real Bun `Worker` through `SharedWorkerThreadPool`, and the bridge.

| Fault                                                                            | Observed                                                                                                                   | Target row                  |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| Crash while starting, ready, busy, draining; a duplicate `close` after terminate | Each enters restarting or stops; the duplicate is ignored; a crash rejects unpinned queued jobs when no other slot is live | C1, C2, B11                 |
| Early restart timer                                                              | Dropped with no rearm; the slot stays restarting and every later submit is rejected                                        | C4, A3 in R/X               |
| Async hang that keeps heartbeating                                               | Only the deadline ends it; it terminates the worker and counts a crash, but the caller never settles                       | D10                         |
| In-flight deadline                                                               | Counted as a crash and rejected as `unavailable`                                                                           | D10                         |
| Restart limit                                                                    | The pool stops for good; nothing recreates it                                                                              | C3, S4, S5                  |
| Cancel during a job                                                              | The caller is rejected, the next job is sent at once, a duplicate cancel and the late result are ignored                   | D7, D4, D8                  |
| Cancel confirmation                                                              | No timer; the worker is never terminated                                                                                   | D7, D12                     |
| Cancel during drain                                                              | The worker is terminated as soon as cancel is sent                                                                         | D7 in D/D, D5               |
| Submit while every slot restarts                                                 | Rejected with queue room                                                                                                   | A3 in R/X                   |
| Retry with another slot live                                                     | The retry goes ahead of unsent work and past `maxQueue`                                                                    | retries removed (section 4) |
| Recreated pool                                                                   | Generations start at 1 again, so a late `ready` of generation 1 matches                                                    | section 2 allocator         |
| Stop during spawn                                                                | The handle that spawn returns is never terminated                                                                          | B11, A8                     |
| `DataCloneError` on send                                                         | Counted as a crash; the slot restarts                                                                                      | A0                          |
| Result over 16 MiB                                                               | Resolves with no cap (executor and real worker)                                                                            | D3, A0                      |
| Stale or missing redaction snapshot                                              | A real worker returns a known secret unredacted, while the main thread redacts it                                          | B2, B3, section 8           |
| Close during `configureDaemonWorkers`                                            | The close is undone; hosts exist after shutdown                                                                            | S9, S13                     |

Observed triples (pool/slot before, event, after), in the notation of section 7 with today's slot names:

| Event             | Triples                                                                                 |
| ----------------- | --------------------------------------------------------------------------------------- |
| `submit`          | R/I → R/S, R/X → R/X (rejected), S/I → S/I (rejected)                                   |
| `workerReady`     | R/S → R/B                                                                               |
| `workerHeartbeat` | R/B → R/B                                                                               |
| `workerCrashed`   | R/S → R/X, R/S → S/I (limit), R/R → R/X, R/B → R/X, R/X → R/X, D/D → S/I, R/B+B → R/X+B |
| `jobCompleted`    | R/B → R/R, R/B → R/B (late, ignored)                                                    |
| `jobCancelled`    | R/B → R/B, R/B → R/B (duplicate), D/D → S/I                                             |
| `jobTimedOut`     | R/B → R/X                                                                               |
| `restartDue`      | R/X → R/X (early), R/X → R/I, S/I → S/I                                                 |
| `drain`           | R/B → D/D                                                                               |

## 12. Model

[WorkerPool.tla](../../tests/models/WorkerPool.tla) models the target. It has two slots, a physical worker per slot (alive, applied snapshot, held jobs, unconfirmed cancels, hang kind), stale `close` messages, the supervisor (active, cooldown, recreating, closed), incarnations, a global generation counter, redaction versions, one sleep and wake, and bounded faults (a crash, an asynchronous hang that keeps heartbeating, or a synchronous hang). The executor applies each event atomically, as section 2 requires.

| Model action                                                       | Rows                                  |
| ------------------------------------------------------------------ | ------------------------------------- |
| `Submit`                                                           | A2 to A4, S11                         |
| `Spawn`, `RestartDue`, `RestartEarly`                              | A3, C4, C5                            |
| `WorkerReady`, `WorkerAck`, `Refresh`                              | B2, B3, B4, A9, S12                   |
| `Dispatch`                                                         | A2, dispatch after B3, D1, D5         |
| `WorkerFinish`, `WorkerAbort`, `WorkerCancelAck`                   | D1, D2, D4, D5, the worker side of D7 |
| `Cancel`                                                           | D6, D7                                |
| `QueuedDeadline`, `SentDeadline`, `ConfirmTimeout`, `ReadyTimeout` | D9, D10, D11, D12, D13, B10           |
| `Expire`, `HeartbeatArrives`, `Sweep`, `Sleep`, `WakeRefresh`      | B5, B7, B8, B9                        |
| `WorkerDies`, `WorkerHangs`, `DeliverClose`                        | C1, C2, C3, B11, B12                  |
| `Drain`, `Close`                                                   | A7, A8, S9                            |
| `CooldownDue`, `RecreateOk`, `RecreateFails`                       | S4 to S7, S13                         |

Properties:

- Safety: `SettledOnce`, `SettlementMatchesState`, `InflightAtMostLimit` (held plus unconfirmed cancels on the physical worker), `NoLeakedWorker`, `RedactedOnly` (no result leaves a worker whose snapshot is older than the job's version, unless the worker refused it), `HealthyNeverBlamed` (no counted teardown hits a live, responsive, current worker).
- Liveness with weak fairness on executor, timer and healthy worker steps: `EveryJobSettles`, `CancelResolves`, `DrainStops`, `NoSlotStuck` (starting, syncing and restarting all end), `Recovers` (cooldown ends in active or closed).

Each guard configuration removes one mechanism from an action that the base configuration also runs. None of them writes the violation directly.

| Configuration                      | Profile   | Mechanism removed                                           | Result                                            | Distinct states |
| ---------------------------------- | --------- | ----------------------------------------------------------- | ------------------------------------------------- | --------------: |
| `worker-pool`                      | core      | none                                                        | all six invariants hold                           |          12,823 |
| `worker-pool-live`                 | core      | none                                                        | all five properties hold                          |          12,823 |
| `worker-pool-recreate`             | recreate  | none                                                        | all six invariants hold                           |           2,638 |
| `worker-pool-recreate-live`        | recreate  | none                                                        | `EveryJobSettles`, `Recovers`, `NoSlotStuck` hold |           2,638 |
| `worker-pool-redaction`            | redaction | none                                                        | all six invariants hold                           |           6,674 |
| `worker-pool-wake`                 | wake      | none                                                        | all six invariants hold                           |           3,887 |
| `worker-pool-fail-closed`          | redaction | the host snapshot push and wait, with the worker check kept | `RedactedOnly` holds                              |           1,730 |
| `worker-pool-no-snapshot-push`     | redaction | the snapshot push and the worker check (today's code)       | `RedactedOnly` fails                              |             130 |
| `worker-pool-no-cancel-hold`       | core      | capacity held through cancel                                | `InflightAtMostLimit` fails                       |             517 |
| `worker-pool-no-confirm-timeout`   | core      | the confirmation timer                                      | `CancelResolves` fails                            |          12,823 |
| `worker-pool-no-deadline`          | core      | the in-flight deadline                                      | `EveryJobSettles` fails                           |          12,823 |
| `worker-pool-no-drain-release`     | core      | release on `cancelAck` during drain                         | `DrainStops` fails                                |          13,912 |
| `worker-pool-no-generation-fence`  | core      | the generation check on `close`                             | `HealthyNeverBlamed` fails                        |             434 |
| `worker-pool-no-incarnation-fence` | recreate  | the incarnation check, with generations restarting at 1     | `HealthyNeverBlamed` fails                        |             192 |
| `worker-pool-no-spawn-fence`       | recreate  | stopping a pool that returns after close                    | `NoLeakedWorker` fails                            |             183 |
| `worker-pool-no-timer-rearm`       | core      | the early timer rearm                                       | `NoSlotStuck` fails                               |           6,089 |
| `worker-pool-no-wake-refresh`      | wake      | the heartbeat refresh on wake                               | `HealthyNeverBlamed` fails                        |              69 |

Profiles: **core** has 2 jobs, a restart limit of 2 and one fault. **recreate** has 1 job, a restart limit of 1 and one fault, so a fault reaches recreation. **redaction** has 2 jobs, two snapshot versions and no fault. **wake** has 1 job, one sleep and no fault. `JAVA_HOME=/opt/homebrew/opt/openjdk bun tests/models/run-models.ts` checks every configuration against `expectations.json`.

The model leaves out: byte caps and cloning (A0, D3), cursor sequence numbers, the queue-full path (A4), recycling (B6), the probe supervisor, health publication, and real clock values. Trace replay against the reducer is not wired for this model yet (section 15).

## 13. Coverage per cell

**M** is the model, **T** is an observed trace at `97ddf7297`, **U** is a unit test the build pass must add. A column list after a letter names the cells it covers.

| Row       | Coverage                                                                                    |
| --------- | ------------------------------------------------------------------------------------------- |
| A0        | U all columns (caller encode, deadline and abort checks); T result cap and `DataCloneError` |
| A1        | U N/I; M starts in R/I                                                                      |
| A2        | M R/R, R/B; T R/R, R/B; U other columns                                                     |
| A3        | M R/I, R/S, R/Y, R/R; T R/I; U R/X (target change), R/B                                     |
| A4        | U all columns (count and bytes)                                                             |
| A5        | U all columns (pin family, incarnation, missing generation)                                 |
| A6        | U all columns                                                                               |
| A7        | M all running columns, D/D; T R/B; U N/I, S/I, waiter resolution                            |
| A8        | M all columns (`Close`); T stop during spawn; U each column's timer disarm                  |
| A9        | M R/Y, R/R, R/B, D/D; U the record-only columns                                             |
| B1        | U R/S                                                                                       |
| B2        | M R/S; T R/S (no snapshot push today); U duplicates                                         |
| B3, B4    | M R/Y, R/R, R/B, D/D; U the ignore columns                                                  |
| B5        | M live columns (`HeartbeatArrives`); T R/B; U the ignore columns                            |
| B6        | U R/R, R/B, then D1 recycle                                                                 |
| B7, B8    | M live columns; U the ignore columns                                                        |
| B9        | M all live columns (`WakeRefresh`); U sweep gap detection                                   |
| B10       | M R/S, R/Y                                                                                  |
| B11       | M stale `close` in every column; T late `ready` and duplicate `close`                       |
| B12       | U live columns                                                                              |
| C1        | M R/S, R/Y, R/R, R/B, D/D; T R/S, R/R, R/B, D/D                                             |
| C2        | M wake deadlines and ready timeouts; U recycle                                              |
| C3        | M every running column through recreation; T R/S                                            |
| C4, C5    | M R/X; T R/X (early timer dropped)                                                          |
| C6        | U R/Y, R/R, R/B, D/D                                                                        |
| D1, D2    | M R/B, D/D (as one finish); T R/B, D/D                                                      |
| D3        | U R/B, D/D; T no cap today                                                                  |
| D4        | M R/B, D/D; T late result after cancel                                                      |
| D5        | M R/B, D/D                                                                                  |
| D6        | M running columns; T R/S                                                                    |
| D7        | M R/B, D/D; T R/B, D/D                                                                      |
| D8        | T duplicate cancel; M disabled by guard                                                     |
| D9        | M running columns; U `redaction_not_ready` variant                                          |
| D10, D11  | M R/B, D/D (awake and waking); T R/B                                                        |
| D12, D13  | M R/B, D/D                                                                                  |
| D14       | M by absence; U all columns                                                                 |
| S1 to S13 | M S4 to S7, S9, S13 for the pool; T S9 race; U every cell, including S10 and S1 superseding |
| P1 to P7  | U every cell                                                                                |

## 14. Review findings and their resolution

| Finding                                                                       | Resolution                                                                                                                                             |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| a1 redaction snapshot lifecycle                                               | Section 8; rows A9, B2 to B4, D9; S1 boot order; model `RedactedOnly`                                                                                  |
| a2 memory and OOM                                                             | Section 9 memory; limits; B6                                                                                                                           |
| a3 `structuredClone`, `DataCloneError`, `messageerror`                        | Section 3 encoding; A0; B12; C6                                                                                                                        |
| a4 payload and result caps                                                    | Section 4; A0, A4, D3                                                                                                                                  |
| a5 sleep, wake, App Nap                                                       | B9 (wall jump and sweep gap), grace of at least 3 s; D11, D13                                                                                          |
| a6 async hang                                                                 | D10; model `worker-pool-no-deadline`                                                                                                                   |
| a7 cancel during completion                                                   | Section 3 cancel rules; D4, D5                                                                                                                         |
| a8 duplicate cancel                                                           | D8                                                                                                                                                     |
| a9 drain during spawn, drain resolution                                       | A7 (R/S and R/Y terminate); `drain()` resolves on S                                                                                                    |
| a10 supervisor and incarnation table                                          | Section 5                                                                                                                                              |
| a11 shutdown during start, cooldown, recreation; persisted state; epoch; exit | S9, S10, S13; health writes                                                                                                                            |
| a12 invalid deadline, aborted signal, `retryable`, `scan next` sequence       | A0; retries removed; section 3 `seq`                                                                                                                   |
| b1 `daemonWorkersEnabled()` false in cooldown                                 | Decision 2; S11                                                                                                                                        |
| b2 send error versus `DataCloneError`                                         | A0 and C6                                                                                                                                              |
| b3 heartbeat refresh on wake                                                  | B9                                                                                                                                                     |
| b4 D8 ambiguous and double settle                                             | D10 and D11 reject once, then teardown excludes that job                                                                                               |
| b5 A3 in stopped and ready                                                    | A3 cells for R/I and R/R                                                                                                                               |
| b6 late spawn during drain                                                    | A7 disarms restart timers; C5 ignores in D/*; B11 terminates a returned handle                                                                         |
| b7 incomplete incarnation fence                                               | Global generation allocator; identity triple; model `worker-pool-no-incarnation-fence`                                                                 |
| b8 nondeterministic release on cancel                                         | Release only on D1 to D3, D5 or teardown                                                                                                               |
| b9 byte cap and mismatched limits                                             | Section 4, one configuration object                                                                                                                    |
| b10 watchdog aborts the tick                                                  | Section 9 removed fallbacks, last paragraph                                                                                                            |
| b11 health scope                                                              | Section 9 health table                                                                                                                                 |
| b12 retries ahead of unsent jobs, `maxQueue`                                  | Retries removed; A4 counts every queued job                                                                                                            |
| c census gaps                                                                 | Section 10                                                                                                                                             |
| d model and evidence                                                          | Sections 11 and 12; committed tests; two slots; real heartbeat expiry, recreation, incarnation, cancel confirmation, redaction; liveness with fairness |

## 15. Open questions

1. **Convex deploys are paused.** The six health fields need a backend change before web can show them. Recommendation: build the daemon, state file, `cast health` and `cast doctor` parts first, and add the Convex fields as optional so that web reads them when the backend ships.
2. **Mobile has no `useDaemonHealth`.** Recommendation: add the degraded machine state to the native machine screen in the same build.
3. **Vault readiness.** Should the snapshot wait for the Vault? Recommendation: no. Version the matcher as it is, the same as the main thread does today, so a Vault outage cannot stop ingest.
4. **Windows.** `configureDaemonWorkers` turns workers off on Windows. With every fallback removed, Windows would lose scan and ingest. Recommendation: run the thread pool on Windows too, and run probe as a plain child process there.
5. **Trace replay.** The Lease and Delivery models replay TLC paths against their reducers. Recommendation: add replay for this model after the build pass, when the reducer has the new events.
6. **Unused operations.** `prepare`, `messagesSdk`, `payloadCodec` and the paged `ingest` cursor have no production caller on the pool path. Recommendation: delete them from the worker in the build.
7. **Slot count.** Recommendation: keep one slot in production until the worker-load bench shows a second slot fits the 16 MiB gate.
