# Owned Agent Launch: Worktree Occupancy, Version Gate, and Account Environment

This document specifies the state machines and invariants for three owned-runtime launch subsystems in `apps/cli/src/execution`, `packages/session-process/src`, and `apps/server/convex`:

- **Section A** — Worktree occupancy and teardown lifecycle (Findings #1 and #2).
- **Section B** — Owned version gate across the daemon's life (Finding #3).
- **Section C** — Account environment census and non-inheritance rule (Finding #4).

Each section records the current write-site census, empirical traces observed in the test suite, and (for Sections A and B) a TLA+ specification of the concurrent races.

---

## A. Worktree occupancy and teardown lifecycle

### States

Each managed worktree key `K = (gitRoot, worktreeName)` (and its resolved path) is in one of seven states:

| State                    | Meaning                                                                                                                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `unclaimed`              | No live owned session holds occupancy on `K`.                                                                                                                                        |
| `claimed(c, e)`          | Conversation `c` at execution epoch `e` owns `K` and may have a live provider process in `K`.                                                                                        |
| `stopping(c, e)`         | Close/teardown has started for `(c, e)`; provider stop is in flight.                                                                                                                 |
| `stopped(c, e)`          | Provider process exit for `(c, e)` is **confirmed** (`closeOwnedProvider` returned `stopped: true`).                                                                                 |
| `stop_unconfirmed(c, e)` | Close attempted for `(c, e)` but provider stop could **not** be confirmed (`stopped: false`, process still alive or unknown). Quarantined; worktree must NOT be released or removed. |
| `released`               | Occupancy for `(c, e)` has been cleared after confirmed stop (or creation failure). Another session or epoch may now claim `K`.                                                      |
| `removed`                | `releaseSessionWorktree` retired and removed the worktree directory on disk after confirmed stop and `retireWorkspace === true`.                                                     |

> **Ownership invariant (Finding #1):** Occupancy is keyed by `(gitRoot, worktreeName)` and stores `{ conversationId: c, epoch: e }`, never `conversationId` alone. Releasing occupancy requires `(c, e)` (or explicit full-conversation teardown after all epochs of `c` are confirmed stopped). Release occurs **only** when provider stop is confirmed (`stopped === true`), matching `releaseLease` in `apps/cli/src/execution/codex-pilot-cleanup.ts`.

> **Teardown safety invariant (Finding #2):** `killConversationBackends` in `packages/session-process/src/teardown.ts` must never remove a worktree while any owned epoch of `c` is in `stop_unconfirmed`. `forgetConversation(c)` must await confirmed close of all children of `c` **before** clearing `ownedConversationCwds` or occupancy, and must surface an error to `killConversationBackends` if any child fails to confirm stop.

### State transition table

| Current state                      | Event                                                                                                        | Guard / Condition                                                                                                                                   | Next state                                           | Side effects / Error                                                                                                                                                 |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `unclaimed` / `released`           | `open(c, e)`                                                                                                 | Name passes `isValidWorktreeName(name)`                                                                                                             | `claimed(c, e)`                                      | Claim `(c, e)` **before** `workspace.toml` / `createWorktreeLegacy`; record `ownedConversationCwds(c, e -> cwd)`. If creation fails, release `(c, e)` -> `released`. |
| `claimed(c, e)`                    | `open(c, e)` (idempotent retry)                                                                              | Same `(c, e)`                                                                                                                                       | `claimed(c, e)`                                      | Reuse existing claim and cwd.                                                                                                                                        |
| `claimed(c1, e1)`                  | `open(c2, e2)`                                                                                               | `c2 !== c1`                                                                                                                                         | `claimed(c1, e1)`                                    | **Refuse** (`Worktree "<name>" is already in use by session <c1>`) before any filesystem side effect.                                                                |
| `claimed(c, e)`                    | `reopen(c, e+1)`                                                                                             | Same `c`, newer epoch `e+1 > e` (epoch handoff: `processItems` ensures epoch `e+1` before `reconcileWork` or `handOffToSuccessor` closes epoch `e`) | `claimed(c, e+1)`                                    | Transfer occupancy holder from `(c, e)` to `(c, e+1)` and update `ownedConversationCwds` for `(c, e+1)`.                                                             |
| `claimed(c, e+1)`                  | `close(c, e)` (epoch `e` close during handoff: `handOffToSuccessor` or `reconcileWork` -> `children.retain`) | Stale epoch `e < currentClaim.epoch`                                                                                                                | `claimed(c, e+1)`                                    | Stop epoch `e`'s provider process and release epoch `e`'s lease if confirmed, but **do NOT delete** occupancy held by `(c, e+1)`.                                    |
| `claimed(c, e)`                    | `close(c, e)` / `move(c, e)` (`stopSourceForMove`)                                                           | Matching `(c, e)`                                                                                                                                   | `stopping(c, e)`                                     | Abort controller, drain if move, call `closeOwnedProvider`.                                                                                                          |
| `stopping(c, e)`                   | `stop_confirmed(c, e)`                                                                                       | `closeOwnedProvider` returns `stopped: true`                                                                                                        | `stopped(c, e)` -> `released`                        | Release lease; release occupancy **iff** current holder is `(c, e)`.                                                                                                 |
| `stopping(c, e)`                   | `stop_unconfirmed(c, e)`                                                                                     | `closeOwnedProvider` returns `stopped: false`                                                                                                       | `stop_unconfirmed(c, e)`                             | Keep lease unreleased; keep occupancy held by `(c, e)`; quarantine child; throw `"Owned Codex cleanup could not be confirmed"`.                                      |
| `stop_unconfirmed(c, e)`           | `stop_confirmed(c, e)` (later probe sees `session.processGone()`)                                            | Process confirmed gone on retry                                                                                                                     | `stopped(c, e)` -> `released`                        | Complete lease release and release occupancy iff holder is `(c, e)`.                                                                                                 |
| `claimed(c, e)` / `stopping(c, e)` | `kill(c)` / `teardown(c)` (`killConversationBackends`)                                                       | `retireWorkspace === true`                                                                                                                          | `stopping(c, e)`                                     | Read `ownedCwd` first; `await forgetProcessExecutionConversation(c)` (which awaits `children.closeConversation(c)` **before** forgetting cwd/occupancy).             |
| `stopped(c, e)` / `released`       | `teardown_gc(c)`                                                                                             | `retireWorkspace === true`, `!error`, all owned epochs of `c` confirmed stopped                                                                     | `removed` (or `released` if `keepReason` keeps tree) | Forget `ownedConversationCwds(c)`; run `releaseSessionMadeWorktrees` and `releaseSessionWorktree(gcCwd, c)`.                                                         |
| `stop_unconfirmed(c, e)`           | `teardown_gc(c)`                                                                                             | Unconfirmed stop propagated as `error` from `forgetProcessExecutionConversation(c)`                                                                 | `stop_unconfirmed(c, e)`                             | **Skip** `releaseSessionWorktree`; keep `ownedConversationCwds(c)` and occupancy; return `{ result, error }`.                                                        |
| `claimed(c, e)`                    | `daemon_restart`                                                                                             | Process exits; in-memory `activeWorktreeOwners` resets                                                                                              | `unclaimed` (in new boot)                            | New boot recovers binding via `applyWorkFeed`, re-claims `(c, e)` on reopen; stale prior boot is fenced by server `daemon_boot_id`.                                  |

### Write-site census (Section A)

| File & location                                                   | State written                                                                                                            | Current behavior                                                                                                                                             | Gap vs spec                                                                                                                                                                                                                 |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/cli/src/execution/owned-worktree.ts:17`                     | `activeWorktreeOwners: Map<string, string>`                                                                              | Maps `gitRoot + "\0" + name` to `conversationId` only.                                                                                                       | **Finding #1**: must store `{ conversationId, epoch }`, allow same-conversation upgrade `e+1 > e`, and ignore release for stale epoch `e < holder.epoch`.                                                                   |
| `apps/cli/src/execution/owned-worktree.ts:40-44`                  | `releaseOwnedWorktreeOccupancy(conversationId)`                                                                          | Deletes every entry matching `conversationId`.                                                                                                               | **Finding #1**: must accept `(conversationId, epoch?)`; when `epoch` is given, delete only if `owner.conversationId === conversationId && owner.epoch === epoch`.                                                           |
| `apps/cli/src/execution/owned-worktree.ts:46-58`                  | `claimWorktreeOccupancy(key, name, conversationId)`                                                                      | Allows same `conversationId`, throws for different `conversationId`.                                                                                         | **Finding #1**: accept `epoch`; allow `owner.conversationId === conversationId && epoch >= owner.epoch` (updating stored epoch to `epoch`), reject stale `epoch < owner.epoch` or different `conversationId`.               |
| `apps/cli/src/execution/codex-pilot-cleanup.ts:421-425`           | `closeOwnedPilotSession` -> `releaseOwnedConversationOccupancy(deps.conversationId)`                                     | Runs unconditionally (even when `stopped === false`) and without `epoch`.                                                                                    | **Finding #1**: gate on `stopped` (matching `releaseLease` at line 418) and pass `deps.epoch`.                                                                                                                              |
| `apps/cli/src/execution/codex-pilot-settings.ts:515-535`          | `ownedConversationCwds`, `recordOwnedConversationCwd`, `forgetOwnedConversationCwd`, `releaseOwnedConversationOccupancy` | `ownedConversationCwds` is keyed by `conversationId`; `forgetOwnedConversationCwd` deletes unconditionally without awaiting close.                           | **Finding #1 & #2**: `releaseOwnedConversationOccupancy(conversationId, epoch?)` forwards `epoch`; `forgetOwnedConversationCwd` runs only after confirmed close.                                                            |
| `apps/cli/src/execution/codex-owned-children.ts:107-114, 133-141` | `closeConversation`, `closeChild`                                                                                        | `closeChild` catches and logs `child.close()` rejections, returning resolved `Promise<void>`.                                                                | **Finding #2**: `closeConversation` must collect/throw unconfirmed-stop errors instead of swallowing them, while `retain` may still log per-child failures without breaking sibling retention.                              |
| `apps/cli/src/execution/runtime-rail.ts:214-219`                  | `forgetConversation(conversationId)`                                                                                     | Calls `this.ownedPilot?.forgetConversation(conversationId)` **before** `await this.ownedPilot?.children.closeConversation(conversationId)`.                  | **Finding #2**: await `closeConversation(conversationId)` **first**; only call `this.ownedPilot?.forgetConversation(conversationId)` if close succeeds (confirmed stop). If close throws, rethrow so teardown sees `error`. |
| `packages/session-process/src/teardown.ts:162-176, 286-309`       | `killConversationBackends`                                                                                               | Awaits `forgetProcessExecutionConversation(conversationId)` without catching into `error`; runs `releaseSessionWorktree` when `Boolean(ownedCwd) && !error`. | **Finding #2**: catch unconfirmed-stop error from `forgetProcessExecutionConversation` into `error` so `if (... && !error)` skips `releaseSessionWorktree` and returns `{ result, error }`.                                 |
| `apps/cli/src/execution/fenced-handoff.ts:76-97`                  | `handOffToSuccessor`                                                                                                     | Calls `driver.stop(current.binding)` for epoch `e` after `successor` (epoch `e+1`) is already ensured in `processItems`.                                     | With `(c, e)`-keyed occupancy, `driver.stop(epoch e)` releases only if holder is `(c, e)`, leaving `(c, e+1)` intact.                                                                                                       |

### Observed empirical traces (Section A)

Verified by running `bun test` on `11ac44390`:

1. **Same-session reuse & cross-session refusal** (`apps/cli/src/execution/owned-worktree.test.ts` — `"resolveOwnedWorktree enforces occupancy across sessions and releases on cleanup"`):
   `unclaimed -> open(conv-a, 1) -> claimed(conv-a, 1) -> open(conv-a, 1) [reuse] -> open(conv-b, 1) [refused: "already in use"] -> release(conv-a) -> released -> open(conv-b, 1) -> claimed(conv-b, 1)`.
2. **Unconfirmed child quarantine** (`apps/cli/src/execution/codex-owned-sessions.test.ts` — `"an unconfirmed child stays quarantined until its provider process is gone"`):
   `claimed(new, 1) -> stop() [close + dispose reject] -> stop_unconfirmed(new, 1) [lease NOT released, child retained] -> adapter.dispose() -> processGone() === true -> processWorkUpdate -> released [lease released]`.
   _Observed gap_: in `11ac44390`, `closeOwnedPilotSession` released worktree occupancy even though `stopped === false` and `releaseLease` was skipped.
3. **Teardown opt-in gate** (`apps/cli/src/worktree-gc.test.ts` — `"daemon GC is opt-in for retirement, never account or agent recycling"`):
   Verified `retireWorkspace = false` default and `Boolean(ownedCwd)` gate in `packages/session-process/src/teardown.ts`.
   _Missing traces (to add in build pass)_:
   - `open(c, 1) -> reopen(c, 2) -> close(c, 1)` preserves `(c, 2)` claim against `open(c2, 1)`.
   - `open(c, 1) -> close(c, 1) [unconfirmed]` keeps occupancy held until confirmed stop.
   - `killConversationBackends(c, retireWorkspace=true)` with unconfirmed owned stop sets `error` and does NOT call `releaseSessionWorktree`.

### TLA+ model (Section A: `OwnedWorktreeLifecycle`)

```tla
---- MODULE OwnedWorktreeLifecycle ----
EXTENDS Naturals

CONSTANTS Convs, MaxEpoch

(*
 * Models one worktree key K shared by candidate conversations Convs
 * across epochs 1..MaxEpoch, with concurrent epoch handoff and teardown.
 *)
VARIABLES
  holder,      \* "none" | [c \in Convs, e \in 1..MaxEpoch]
  procState,   \* [Convs x (1..MaxEpoch) -> {"idle", "running", "stopping", "stopped", "unconfirmed"}]
  removed      \* BOOLEAN: worktree directory removed on disk

vars == <<holder, procState, removed>>

EpochRange == 1..MaxEpoch
Holders == {"none"} \cup [c: Convs, e: EpochRange]

Init ==
  /\ holder = "none"
  /\ procState = [p \in Convs \X EpochRange |-> "idle"]
  /\ removed = FALSE

\* Open a fresh conversation/epoch on an unclaimed worktree.
OpenFresh(c, e) ==
  /\ ~removed
  /\ holder = "none"
  /\ procState[<<c, e>>] = "idle"
  /\ holder' = [c |-> c, e |-> e]
  /\ procState' = [procState EXCEPT ![<<c, e>>] = "running"]
  /\ UNCHANGED removed

\* Epoch handoff: same conversation opens epoch e2 > e1 while e1 is still running/stopping.
ReopenNextEpoch(c, e1, e2) ==
  /\ ~removed
  /\ e2 > e1
  /\ holder = [c |-> c, e |-> e1]
  /\ procState[<<c, e2>>] = "idle"
  /\ holder' = [c |-> c, e |-> e2]
  /\ procState' = [procState EXCEPT ![<<c, e2>>] = "running"]
  /\ UNCHANGED removed

BeginStop(c, e) ==
  /\ procState[<<c, e>>] = "running"
  /\ procState' = [procState EXCEPT ![<<c, e>>] = "stopping"]
  /\ UNCHANGED <<holder, removed>>

\* Confirmed stop releases holder ONLY if (c, e) is still the current holder.
ConfirmStop(c, e) ==
  /\ procState[<<c, e>>] \in {"stopping", "unconfirmed"}
  /\ procState' = [procState EXCEPT ![<<c, e>>] = "stopped"]
  /\ holder' = IF holder = [c |-> c, e |-> e] THEN "none" ELSE holder
  /\ UNCHANGED removed

\* Unconfirmed stop quarantines (c, e) and MUST NOT release holder.
FailStopUnconfirmed(c, e) ==
  /\ procState[<<c, e>>] = "stopping"
  /\ procState' = [procState EXCEPT ![<<c, e>>] = "unconfirmed"]
  /\ UNCHANGED <<holder, removed>>

\* Teardown removes worktree ONLY after every epoch of c is confirmed stopped (none running/stopping/unconfirmed) and holder is released.
TeardownRemove(c) ==
  /\ ~removed
  /\ holder = "none"
  /\ \A e \in EpochRange : procState[<<c, e>>] \notin {"running", "stopping", "unconfirmed"}
  /\ \A c2 \in Convs, e2 \in EpochRange : procState[<<c2, e2>>] \notin {"running", "stopping", "unconfirmed"}
  /\ removed' = TRUE
  /\ UNCHANGED <<holder, procState>>

Next ==
  \/ \E c \in Convs, e \in EpochRange : OpenFresh(c, e)
  \/ \E c \in Convs, e1, e2 \in EpochRange : ReopenNextEpoch(c, e1, e2)
  \/ \E c \in Convs, e \in EpochRange : BeginStop(c, e)
  \/ \E c \in Convs, e \in EpochRange : ConfirmStop(c, e)
  \/ \E c \in Convs, e \in EpochRange : FailStopUnconfirmed(c, e)
  \/ \E c \in Convs : TeardownRemove(c)

\* Safety 1: No two different conversations ever have running/unconfirmed processes in K simultaneously.
NoDualConversationRunning ==
  \A c1, c2 \in Convs, e1, e2 \in EpochRange :
    (procState[<<c1, e1>>] \in {"running", "stopping", "unconfirmed"}
     /\ procState[<<c2, e2>>] \in {"running", "stopping", "unconfirmed"})
    => c1 = c2

\* Safety 2: A running or unconfirmed epoch of the latest holder is never unclaimed.
LiveHolderNotClearedByStaleEpoch ==
  \A c \in Convs, e \in EpochRange :
    (procState[<<c, e>>] \in {"running", "unconfirmed"}
     /\ ~\E e2 \in EpochRange : e2 > e /\ procState[<<c, e2>>] # "idle")
    => holder = [c |-> c, e |-> e]

\* Safety 3: Worktree is never removed while any process is running, stopping, or unconfirmed.
NoRemoveWhileLiveOrUnconfirmed ==
  removed => \A c \in Convs, e \in EpochRange : procState[<<c, e>>] \in {"idle", "stopped"}

Spec == Init /\ [][Next]_vars
====
```

---

## B. The owned version gate across the daemon's life

### States

Per owned agent `a \in {"claude", "codex"}` inside `OwnedProfileSet` (`apps/cli/src/execution/driver.ts`), plus the daemon's registered boot snapshot `(registeredOwned, registeredUnsupported)` on `execution_daemon_boots`:

| State                                      | Meaning                                                                                                                                   |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `unknown`                                  | Initial state before the first probe runs.                                                                                                |
| `probing`                                  | A version probe (`runVersion`) or profile load (`gated()`) is currently in flight.                                                        |
| `supported(v)`                             | Installed binary version `v` satisfies `MIN_PROVIDER_VERSIONS[a] <= v < MAX_EXCLUSIVE_PROVIDER_VERSIONS[a]`. Agent is in `ownedAgents()`. |
| `unsupported(reason, v)`                   | Installed binary version is `version-too-old`, `version-too-new`, or `unreadable`. Agent is in `unsupportedAgents()`.                     |
| `failed(reason, retryAfter, retryDelayMs)` | Transient probe failure (`missing`, `timeout`, `probe-error`). Eligible to retry once `now >= retryAfter`.                                |

> **Retry & boot-sync invariant (Finding #3):**
>
> 1. **Backoff starts at settlement**, never before the probe begins: `retryAfter = nowFn() + retryDelayMs` is computed inside `.then()` / `.catch()` when `loadGated()` finishes, not from the pre-probe `now`.
> 2. **Production retry trigger**: when `checkVersions()` ends with any agent in `failed`, `DaemonExecutionRuntime` schedules a retry timer for `nextRetryDelayMs()` (unref'd, cancelled in `stop()`) **and** `applyWorkFeed` calls `refreshOwnedBoot()` whenever `hasPendingVersionRetry()` is true and backoff has expired.
> 3. **Boot re-registration on change**: whenever `checkVersions()` changes `(ownedAgents, unsupportedAgents)` relative to the last registered boot snapshot, `DaemonExecutionRuntime` calls `controlPlane.registerBoot(...)` and updates the work-feed subscription so the server's `execution_daemon_boots` row and work feed immediately reflect the newly admitted (or newly unsupported) agent.

### State transition table

| Current state                                     | Event                                                                    | Guard / Condition                                    | Next state                                                                | Side effects                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `unknown`                                         | `daemon_boot` (`runtime.start()`)                                        | `checkVersions()` invoked                            | `probing`                                                                 | Load gated profiles and run `checkVersion()` per agent.                                                                                                                                                                                                                                                                                                                                                        |
| `probing`                                         | `probe_supported(v)`                                                     | `checkProviderVersion(a, v) === "supported"`         | `supported(v)`                                                            | Add profile to `ready`; log supported version; if boot snapshot changed, call `registerBoot`.                                                                                                                                                                                                                                                                                                                  |
| `probing`                                         | `probe_unsupported(reason, v)`                                           | `too-old`, `too-new`, or `unparseable`               | `unsupported(reason, v)`                                                  | Record user-visible message in `unsupportedMessages`; log; if boot snapshot changed, call `registerBoot` (so server fails new launches visibly instead of falling back to tmux).                                                                                                                                                                                                                               |
| `probing`                                         | `probe_failed_or_timeout(reason)`                                        | `missing`, `timeout`, `probe-error`, or thrown error | `failed(reason, settledAt + retryDelayMs, min(retryDelayMs * 2, 60_000))` | Clear `checking` in `finally`; set `retryAfter` from **settlement time** `Date.now()`; schedule daemon retry timer.                                                                                                                                                                                                                                                                                            |
| `failed(...)`                                     | `work_feed_update`                                                       | `now < retryAfter`                                   | `failed(...)` (unchanged)                                                 | No-op; wait for backoff to expire.                                                                                                                                                                                                                                                                                                                                                                             |
| `failed(...)`                                     | `backoff_expired` (timer or `work_feed_update` with `now >= retryAfter`) | `!stopped` and `!checking`                           | `probing`                                                                 | Re-run `loadGated()` for non-terminal agents only; on transition to `supported` or `unsupported`, re-send `registerBoot` and refresh work subscription.                                                                                                                                                                                                                                                        |
| `supported(v)`                                    | `work_feed_update` / `backoff_expired`                                   | Terminal for this binary mtime/boot                  | `supported(v)`                                                            | Never re-probed on routine ticks.                                                                                                                                                                                                                                                                                                                                                                              |
| `unsupported(reason, v)`                          | `work_feed_update` / `backoff_expired`                                   | Binary unchanged on disk                             | `unsupported(reason, v)`                                                  | Never re-probed on routine ticks.                                                                                                                                                                                                                                                                                                                                                                              |
| `unsupported(reason, v)` / `failed(missing, ...)` | `agent_upgrade_on_disk`                                                  | Binary path mtime/inode changes (or daemon restarts) | `probing` (on next boot, or if mtime-checked on work feed / retry)        | On daemon restart, gate resets to `unknown -> probing -> supported(v2)` and `registerBoot` publishes the new `owned_agents` (clearing `unsupported_agents` and clearing any `unownedRuntimeError` flags). Within a single boot, `failed(missing)` recovers automatically once the binary appears and backoff expires; `unsupported` recovers on daemon restart (or explicit re-probe if binary mtime changes). |

### Write-site census (Section B)

| File & location                                           | State written                                                                                 | Current behavior                                                                                                                                               | Gap vs spec                                                                                                                                                                            |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/cli/src/execution/driver.ts:252-260`                | `ready`, `gates`, `unsupportedMessages`, `checking`, `complete`, `retryAfter`, `retryDelayMs` | Tracks gate state and backoff in `OwnedProfileSet`.                                                                                                            | Needs `nextRetryAt()` / `hasRetryableFailure()` accessor and settlement-time clock.                                                                                                    |
| `apps/cli/src/execution/driver.ts:302-324`                | `checkVersions(now = Date.now())`                                                             | Computes `this.retryAfter = now + this.retryDelayMs` using the `now` captured **before** `loadGated()` ran (so a 5s timeout immediately expires a 5s backoff). | **Finding #3**: compute `retryAfter = clock() + retryDelayMs` at settlement inside `.then()` / `.catch()`, not from pre-probe `now`.                                                   |
| `apps/cli/src/execution/driver.ts:352-415`                | `admit(profile)`                                                                              | Transitions `unknown                                                                                                                                           | failed -> probing -> supported                                                                                                                                                         | unsupported | failed`; `unsupported` is terminal. | Legal transitions already enforced by `transitionGate`; keep `checking` cleared in `.finally()`. |
| `apps/cli/src/execution/runtime-rail.ts:164-199`          | `start()` -> `checkVersions()` -> `registerBoot()` -> `subscribeExecutionWork()`              | Calls `checkVersions()` and `registerBoot()` **once** at boot. Never schedules a retry timer.                                                                  | **Finding #3**: schedule retry timer when `ownedPilot.profiles.nextRetryAt()` is set, and re-send `registerBoot` + refresh subscription if `(ownedAgents, unsupportedAgents)` changes. |
| `apps/cli/src/execution/runtime-rail.ts:221-235`          | `applyWorkFeed(value)`                                                                        | Never checks whether a failed version probe is due for retry.                                                                                                  | **Finding #3**: if a retry is due (`now >= nextRetryAt`), invoke `refreshOwnedBoot()` before processing work.                                                                          |
| `apps/server/convex/lib/execution-daemon.state.ts:96-143` | `registerExecutionDaemonBootInDb`                                                             | Idempotently updates `execution_daemon_boots.owned_agents` and `unsupported_agents` and clears/sets `unownedRuntimeError` when they change.                    | Already supports re-registration from the same `daemon_boot_id` when `owned_agents` or `unsupported_agents` changes!                                                                   |

### Observed empirical traces (Section B)

Verified by running `bun test` on `11ac44390`:

1. **Failed probe retry with backoff (unit)** (`apps/cli/src/execution/owned-profile-set.test.ts` — `"a failed probe retries on a later check while an unsupported probe is not re-probed"`):
   `unknown -> checkVersions(1_000) -> failed(timeout) -> checkVersions(2_000) [skipped] -> checkVersions(6_000) -> probing -> supported(2.1.326)`.
   _Observed gap_: in `11ac44390`, `retryAfter` was computed from `1_000` (start of probe) rather than settlement time, AND `DaemonExecutionRuntime` never called `checkVersions()` again after `start()` or re-sent `registerBoot()`.
2. **Admit catch with terminal gate** (`apps/cli/src/execution/owned-profile-set.test.ts` — `"admit catch keeps terminal gate state and clears checking in finally when log throws"`):
   `unknown -> probing -> unsupported -> log throws -> catch preserves unsupported & clears checking in finally`.
3. **Server boot unsupported fail-visible** (`apps/server/convex/owned-claude-enrollment.test.ts` — `"a boot with unsupported_agents fails new launches visibly without falling back to tmux"`):
   `registerBoot(unsupported_agents: [{ agent: "claude", ... }]) -> createSession(claude_code) -> status: "completed", session_error: "Owned launch failed: ...", 0 daemon_commands`.
   _Missing traces (to add in build pass)_:
   - `runtime.start()` with a failing probe -> backoff expires -> retry succeeds -> `registerBoot` is sent a second time with `owned_agents: ["claude"]` and work subscription refreshes.
   - A probe that takes 5s to time out sets `retryAfter = settlementTime + 5_000`, so a check 1s after settlement is still skipped.

### TLA+ model (Section B: `OwnedVersionGate`)

```tla
---- MODULE OwnedVersionGate ----
EXTENDS Naturals

CONSTANTS MaxTime

(*
 * Models one owned agent's version gate in the daemon and its mirrored
 * boot row on the server across boot, probe timeout/failure, backoff
 * measured from settlement, retry, and boot re-registration.
 *)
VARIABLES
  now,           \* 0..MaxTime
  gate,          \* "unknown" | "probing" | "supported" | "unsupported" | "failed"
  checking,      \* BOOLEAN
  retryAfter,    \* 0..MaxTime+10
  probeStarted,  \* 0..MaxTime
  bootSynced     \* "none" | "owned" | "unsupported"

vars == <<now, gate, checking, retryAfter, probeStarted, bootSynced>>

Init ==
  /\ now = 0
  /\ gate = "unknown"
  /\ checking = FALSE
  /\ retryAfter = 0
  /\ probeStarted = 0
  /\ bootSynced = "none"

Tick ==
  /\ now < MaxTime
  /\ now' = now + 1
  /\ UNCHANGED <<gate, checking, retryAfter, probeStarted, bootSynced>>

\* Triggered by daemon_boot, backoff timer, or work_feed_update.
StartProbe ==
  /\ ~checking
  /\ gate \in {"unknown", "failed"}
  /\ now >= retryAfter
  /\ gate' = "probing"
  /\ checking' = TRUE
  /\ probeStarted' = now
  /\ UNCHANGED <<now, retryAfter, bootSynced>>

ProbeSupported ==
  /\ checking
  /\ gate = "probing"
  /\ gate' = "supported"
  /\ checking' = FALSE
  /\ retryAfter' = 0
  /\ UNCHANGED <<now, probeStarted, bootSynced>>

ProbeUnsupported ==
  /\ checking
  /\ gate = "probing"
  /\ gate' = "unsupported"
  /\ checking' = FALSE
  /\ retryAfter' = 0
  /\ UNCHANGED <<now, probeStarted, bootSynced>>

\* Backoff starts at settlement time `now`, NEVER at `probeStarted`.
ProbeFailed ==
  /\ checking
  /\ gate = "probing"
  /\ gate' = "failed"
  /\ checking' = FALSE
  /\ retryAfter' = now + 2
  /\ UNCHANGED <<now, probeStarted, bootSynced>>

\* Whenever gate reaches supported or unsupported and differs from bootSynced, re-register boot.
RegisterBoot ==
  /\ ~checking
  /\ ( (gate = "supported" /\ bootSynced # "owned" /\ bootSynced' = "owned")
     \/ (gate = "unsupported" /\ bootSynced # "unsupported" /\ bootSynced' = "unsupported") )
  /\ UNCHANGED <<now, gate, checking, retryAfter, probeStarted>>

Next ==
  \/ Tick
  \/ StartProbe
  \/ ProbeSupported
  \/ ProbeUnsupported
  \/ ProbeFailed
  \/ RegisterBoot

\* Safety 1: No probe starts before backoff expires.
RespectsBackoff ==
  (gate = "probing" /\ retryAfter > 0) => probeStarted >= retryAfter

\* Safety 2: After a failed probe settles, retryAfter is strictly after probeStarted.
BackoffFromSettlement ==
  (gate = "failed") => retryAfter > probeStarted

\* Safety 3: Terminal states never regress to failed or probing.
TerminalStatesStable ==
  (bootSynced = "owned" => gate = "supported")
  /\ (bootSynced = "unsupported" => gate = "unsupported")

Spec == Init /\ [][Next]_vars
====
```

---

## C. Account environment census

### Normative rule

> **An owned session's account environment is built only from the account spec, never inherited.**
>
> 1. `openOwnedProvider` (`apps/cli/src/execution/codex-pilot-cleanup.ts`) must strip **every** account-selecting variable listed below (plus `AGENT_SCRUBBED_ENV_VARS` and `AGENT_LAUNCH_UNSET_ENV` from `apps/cli/src/agentEnv.ts`) from the inherited `process.env` before applying `options.env`.
> 2. Every credential file listed in `LaunchAccountEnvSpec.files` (`apps/cli/src/ccAccounts.ts`) must yield at least one parsed `export KEY=VALUE` entry; an empty or unparseable credential file in `owned-launch-env.ts` must **fail closed** (`OwnedOpenError(..., true)`) instead of returning `{}` and silently falling back to the machine's global keychain account.

### Complete census of account-selecting environment variables

#### Claude account & billing-route variables

| Variable                                                                       | Selects / affects                                                         | Precedence & leak hazard                                                                                                                                                                                                        | Sources in codebase                                                                                                                                                 |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CLAUDE_CODE_OAUTH_TOKEN`                                                      | Claude OAuth setup-token credential                                       | Outranks credential store and keychain (`STORE_OUTRANKING_ENV`). **Currently NOT stripped by `scrubAgentEnv` or `openOwnedProvider`**, so a daemon that inherited it leaks it into active-profile and unpinned owned sessions.  | `apps/cli/src/processEnv.ts:24`, `apps/cli/src/ccAccounts.ts:1739`, `apps/cli/src/subscriptionCall.ts:114`                                                          |
| `ANTHROPIC_API_KEY`                                                            | Anthropic API key billing                                                 | Outranks Claude subscription login (`STORE_OUTRANKING_ENV`). Bills API credits instead of subscription if inherited.                                                                                                            | `apps/cli/src/processEnv.ts:26`, `apps/cli/src/ccAccounts.ts:2256,2288`, `apps/cli/src/providerKeyLaunch.ts:12`, `apps/cli/src/subscriptionCall.ts:94`              |
| `ANTHROPIC_AUTH_TOKEN`                                                         | Anthropic bearer auth token                                               | Outranks Claude subscription login (`STORE_OUTRANKING_ENV`).                                                                                                                                                                    | `apps/cli/src/processEnv.ts:25`, `apps/cli/src/ccAccounts.ts:2256,2288`, `apps/cli/src/subscriptionCall.ts:94`                                                      |
| `CLAUDE_SECURESTORAGE_CONFIG_DIR`                                              | Claude Code credential store directory (fleet store or per-profile store) | Redirects Claude Code's credential read away from keychain. **Currently NOT stripped by `scrubAgentEnv` or `openOwnedProvider`**, so an inherited store dir leaks into active-profile (`files: []`) or keychain owned sessions. | `apps/cli/src/processEnv.ts:33,198`, `apps/cli/src/ccAccounts.ts:1094,1297,1659,2080`                                                                               |
| `CLAUDE_CONFIG_DIR`                                                            | Claude Code config & keychain item namespace                              | Selects a different macOS keychain item and `~/.claude*` directory (`ccKeychain.ts:4-15`). Must never be inherited from a daemon started inside an account-scoped shell alias.                                                  | `apps/cli/src/ccKeychain.ts:4-45`, `apps/cli/src/claudeConfigDirs.ts:5-65`, `apps/cli/src/subscriptionCall.ts:89,113`, `apps/cli/src/cloud/mirror/transform.ts:138` |
| `CODECAST_CC_ACCOUNT`                                                          | Codecast's account attribution tag for statusLine hook and refresh gate   | Causes wrong account attribution if inherited from a parent session or daemon shell.                                                                                                                                            | `apps/cli/src/ccAccounts.ts:2621`                                                                                                                                   |
| `ANTHROPIC_BASE_URL`                                                           | Custom API / proxy endpoint                                               | Routes Claude requests off the selected account to a proxy/gateway.                                                                                                                                                             | `apps/cli/src/subscriptionCall.ts:94`, `apps/cli/src/cloud/mirror/transform.ts:141`, `apps/cli/src/remote/agentAuth.ts`                                             |
| `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY` | Cloud provider billing backends                                           | Routes Claude calls off the Anthropic subscription entirely.                                                                                                                                                                    | `apps/cli/src/subscriptionCall.ts:94`, `apps/cli/src/cloud/mirror/transform.ts:134-136`                                                                             |

#### Codex account & billing-route variables

| Variable              | Selects / affects                                                   | Precedence & leak hazard                                                                                                                                    | Sources in codebase                                                                                                                                             |
| --------------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CODEX_HOME`          | Codex auth (`auth.json`), config (`config.toml`), and session store | Selects which ChatGPT/Codex account `codex app-server` authenticates as. Inheriting an unintended `CODEX_HOME` runs the session on the wrong Codex account. | `apps/cli/src/codex-app-server.ts:399`, `apps/cli/src/codexAccounts.ts:9,164,382`, `apps/cli/src/codexUsage.ts:307-312`, `apps/cli/src/remote/agentAuth.ts:259` |
| `CODECAST_CODEX_HOME` | Codecast's override for default Codex home                          | Redirects Codex account discovery/usage away from `~/.codex`.                                                                                               | `apps/cli/src/codexUsage.ts:65`                                                                                                                                 |
| `OPENAI_API_KEY`      | OpenAI API key billing                                              | Outranks ChatGPT subscription login in Codex (`codexAuthDecode.ts:30,54`).                                                                                  | `apps/cli/src/codexAuthDecode.ts:30,54,75`                                                                                                                      |
| `CODEX_API_KEY`       | Codex-specific API key                                              | Alternative API-key credential checked alongside `OPENAI_API_KEY`.                                                                                          | `apps/cli/src/codexAuthDecode.ts:54`                                                                                                                            |
| `OPENAI_BASE_URL`     | Custom OpenAI / proxy endpoint                                      | Routes Codex requests off the selected account endpoint.                                                                                                    | Standard Codex/OpenAI SDK env var (must be stripped unless explicitly set by account spec).                                                                     |

### Current gaps (Finding #4)

1. **`openOwnedProvider` (`apps/cli/src/execution/codex-pilot-cleanup.ts:548-553`)**:
   Spreads `...process.env` directly into `baseEnv` without stripping `CLAUDE_SECURESTORAGE_CONFIG_DIR`, `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CONFIG_DIR`, `CODECAST_CC_ACCOUNT`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_*`, `CODEX_HOME`, `CODECAST_CODEX_HOME`, `OPENAI_API_KEY`, `CODEX_API_KEY`, or `OPENAI_BASE_URL` (nor `AGENT_SCRUBBED_ENV_VARS` / `AGENT_LAUNCH_UNSET_ENV`). When `launchAccountEnv(pin)` returns `files: []` (active profile or keychain fallback) or when Codex opens with no `options.env`, inherited daemon env vars leak straight into the child process.
2. **Empty credential file (`apps/cli/src/execution/owned-launch-env.ts:13-39`)**:
   `parseEnvExports(filePath)` returns `{}` if the file exists on disk but is empty (0 bytes) or contains no valid `export KEY=VALUE` lines, allowing the session to launch without the credential and silently fall back to the machine's global keychain. It must throw `OwnedOpenError(\`Claude account credential file \${filePath} contained no exported credentials\`, true)`when`Object.keys(result).length === 0`.

---

## Coverage matrix (for the build pass)

| Area | Cell / Invariant                                                                                                                                                        | Existing test                                              | Needed in build pass                                                |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------- |
| A1   | `open(c, 1) -> reopen(c, 2) -> close(c, 1)` keeps `(c, 2)` occupancy                                                                                                    | —                                                          | Add unit + pilot handoff test in `owned-worktree.test.ts`           |
| A2   | `close(c, 1)` with `stopped: false` keeps occupancy until confirmed stop                                                                                                | Partial (`codex-owned-sessions.test.ts` checks lease only) | Add occupancy assertion to unconfirmed-stop test                    |
| A3   | `killConversationBackends(retireWorkspace: true)` with unconfirmed owned stop skips `releaseSessionWorktree` and returns error                                          | —                                                          | Add test in `packages/session-process/test/teardown-safety.test.ts` |
| A4   | `forgetConversation(c)` awaits close before clearing `ownedConversationCwds`                                                                                            | —                                                          | Add ordering test in `apps/cli/src/execution/`                      |
| B1   | Failed probe retries after backoff in `DaemonExecutionRuntime` and re-sends `registerBoot`                                                                              | Unit only (`owned-profile-set.test.ts`)                    | Add runtime-rail retry + `registerBoot` re-send test                |
| B2   | Backoff starts at probe settlement, not probe start                                                                                                                     | —                                                          | Add slow-timeout test in `owned-profile-set.test.ts`                |
| C1   | Inherited `CLAUDE_SECURESTORAGE_CONFIG_DIR` / `CLAUDE_CODE_OAUTH_TOKEN` / `CODEX_HOME` / `OPENAI_API_KEY` are stripped before `openOwnedProvider` applies `options.env` | —                                                          | Add env-isolation tests in `owned-launch-env.test.ts`               |
| C2   | Empty credential file fails closed with terminal `OwnedOpenError`                                                                                                       | —                                                          | Add empty-file test in `owned-launch-env.test.ts`                   |
