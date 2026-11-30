# Owned agent launch: worktree locks, the version gate, and the account environment

This document specifies three parts of the owned launch path for Claude and Codex:

- **Part A.** The worktree lock. It records which conversation and which epochs occupy a worktree, and it survives a daemon crash.
- **Part B.** The version gate for each agent, and the registration of the daemon boot on the server.
- **Part C.** The account environment that every owned provider process receives.

Each part gives the states, the events, a census of the code that writes the state today, and the change that each site needs. The TLA+ models are in `tests/models` (Part E). The fault-injection traces are in two test files (Part F). Each trace is a `test.failing` that states the target behavior. Today it fails for the reason shown in the trace table. The build pass changes each `test.failing` to `test` when the code makes it pass.

The rules for the build pass: one system, no fallback, no backward compatibility, no code comments, kebab-case file names.

## Settled decisions

| #   | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| D1  | A session with no pinned account uses the machine's active login. The daemon resolves that login to an explicit account spec. The child never inherits an account from the daemon environment.                                                                                                                                                                                                                                             |
| D2  | A failed probe (the binary is missing, the probe times out, or the probe fails) makes new launches of that agent fail visibly. There is no tmux fallback.                                                                                                                                                                                                                                                                                  |
| D3  | Version output that the gate cannot parse is `unsupported`. A non-zero exit or a timeout is `failed`. Each agent has its own backoff.                                                                                                                                                                                                                                                                                                      |
| D4  | The gate records the binary's mtime and inode at each probe, and compares them at each launch. An upgrade recovers without a restart. A downgrade or a removal stops new launches. Live sessions continue. A change makes the daemon register again. `unsupported` is not terminal for a boot.                                                                                                                                             |
| D5  | Each held worktree has a lock on disk. The lock holds the conversation, the set of epochs, the boot id and the provider PID. The daemon reconciles the locks at boot. An unconfirmed stop gets a bounded number of retries, and each retry sends a fresh SIGKILL to the process group. Owned Claude exposes `processGone` and the PID. If the process survives every retry, the session gets a visible `session_error` and the lock stays. |
| D6  | A name that another conversation holds fails visibly. A default name includes the conversation id.                                                                                                                                                                                                                                                                                                                                         |
| D7  | One builder makes the environment for every owned path. It removes every cloud billing, auth and routing variable. It keeps the proxy and TLS variables. Then it applies the account spec and nothing else.                                                                                                                                                                                                                                |
| D8  | Codex accounts work like Claude accounts. `resolveCodexAccount` resolves the account, and the builder sets `CODEX_HOME` from it.                                                                                                                                                                                                                                                                                                           |

---

## Part A. The worktree lock

### A.1 The key and the lock record

The key of a worktree is the `realpath` of its directory. The daemon computes the directory from the `realpath` of the git root (`git rev-parse --show-toplevel`, then `realpath`) and the worktree name. If the daemon cannot resolve the git root, the launch fails with an error that says the git root cannot be resolved. Today `resolveGitRoot` in `apps/cli/src/execution/owned-worktree.ts` returns the project path when git fails. The build pass removes that fallback.

The lock is one JSON file per key: `<git common dir>/codecast-locks/<sha256 of key>.json`. The daemon writes it with an atomic create (write to a temporary file, then `link` without replace, so two writers cannot both succeed). The file is the only authority for occupancy. The in-memory map `activeWorktreeOwners` goes away.

| Field            | Meaning                                                                                                                            |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `path`           | The canonical worktree path (the key).                                                                                             |
| `conversationId` | The conversation that holds the worktree.                                                                                          |
| `epochs`         | The set of epochs of that conversation that may have a provider process in the worktree. Each entry is `{ epoch, pid, pidStart }`. |
| `bootId`         | The daemon boot that wrote the lock last.                                                                                          |
| `retiring`       | `true` while `releaseSessionWorktree` removes the directory.                                                                       |

`pidStart` is the start time of the process (from `ps -o lstart=`). A PID is alive only when a process with that PID exists and has the same start time. This prevents a reused PID from keeping a lock.

When the directory exists, the daemon also runs `git worktree lock --reason "codecast <conversationId> pid <pid>"`. This mark comes from the lock file and is not a second record. It makes `git worktree remove` and `git worktree prune` refuse the tree. The `pid` text matches the format that `releaseTree` in `apps/cli/src/worktreeGc.ts` already reads.

### A.2 States of a key

| State             | Lock file                                    | Directory          | Meaning                                                                                                 |
| ----------------- | -------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------- |
| `free`            | none                                         | absent or present  | No conversation holds the key.                                                                          |
| `creating`        | conversation c, epochs {e}, PID unset        | being created      | The lock was written before `git worktree add` or `acquireWorkspace`.                                   |
| `held`            | conversation c, epochs S (not empty)         | present            | Conversation c holds the key. Each epoch in S has a provider process or is about to open one.           |
| `missing_on_disk` | conversation c, epochs S                     | absent             | Somebody removed the directory while c held it. A reopen by c creates it again (`creating`).            |
| `retiring`        | conversation c, epochs {}, `retiring = true` | present, then gone | `releaseSessionWorktree` is removing the directory. Every claim is refused until the removal completes. |
| `crash_surviving` | lock file from an older boot                 | any                | The daemon restarted. The lock is held until reconciliation reads it (A.5).                             |

An epoch in S has one of these phases. The phase lives in memory. Only the presence of the epoch in S lives on disk.

| Phase         | Meaning                                                                                                                      |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `claimed`     | The epoch is in S. The provider has not started.                                                                             |
| `open`        | The provider process runs. Its PID and start time are in the lock.                                                           |
| `stopping`    | A stop is in progress: the daemon sent the close, then a SIGKILL to the process group.                                       |
| `unconfirmed` | The stop attempt ended and the process still exists. A retry is due.                                                         |
| `stuck`       | Every retry failed. The session has a visible `session_error`. The epoch stays in S. The daemon keeps checking for the exit. |
| `done`        | The process exit is confirmed. The epoch has left S.                                                                         |

**The release rule.** An epoch leaves S only when its process exit is confirmed, or when it never started (open or create failed). The lock file is deleted only when S is empty and the key is not `retiring`. A release always names the epoch: `release(c, e)`. Nothing releases "every key of a conversation".

### A.3 Events

| State                              | Event                                                                       | Guard                                                       | Next state                                          | Effect                                                                                                                                                       |
| ---------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `free`                             | `claim(c, e)`                                                               | directory absent                                            | `creating`                                          | Write the lock, then create the worktree.                                                                                                                    |
| `free`                             | `claim(c, e)`                                                               | directory present (a removed lock, a reused name)           | `held`, e `claimed`                                 | Write the lock. Reuse the directory.                                                                                                                         |
| `creating`                         | `create_done`                                                               | —                                                           | `held`, e `claimed`                                 | Run `git worktree lock`.                                                                                                                                     |
| `creating`                         | `create_failed(c, e)`                                                       | —                                                           | `free` if S = {e}, else `held` or `missing_on_disk` | `release(c, e)`. Return the creation error to the launch.                                                                                                    |
| `held`, e `claimed`                | `open_ok(c, e, pid)`                                                        | —                                                           | e `open`                                            | Write the PID and start time into the lock.                                                                                                                  |
| `held`, e `claimed`                | `open_failed(c, e)`                                                         | —                                                           | e `done`                                            | `release(c, e)`. Other epochs in S are not touched.                                                                                                          |
| `held` by c, S = {e}               | `claim(c, e2)`, e2 > every epoch c used                                     | epoch handoff                                               | `held`, S = {e, e2}                                 | Add e2. Epoch e stays until its own stop is confirmed.                                                                                                       |
| `held` by c                        | `claim(c, e2)`, e2 ≤ an epoch c used                                        | stale epoch                                                 | unchanged                                           | Refuse: "Epoch e2 of <c> is older than the epoch that holds worktree <name>".                                                                                |
| `held` by c                        | `claim(c2, e)`, c2 ≠ c                                                      | contention                                                  | unchanged                                           | Refuse before any file change: "Worktree <name> is in use by session <c>".                                                                                   |
| `creating` by c                    | `claim(c2, e)`                                                              | contention                                                  | unchanged                                           | The same refusal.                                                                                                                                            |
| `missing_on_disk` by c             | `claim(c2, e)`                                                              | contention                                                  | unchanged                                           | The same refusal. A process of c can still run in the deleted directory.                                                                                     |
| `missing_on_disk` by c             | `claim(c, e2)`, e2 newer                                                    | reopen                                                      | `creating`                                          | Create the directory again.                                                                                                                                  |
| `retiring`                         | `claim(any, e)`                                                             | —                                                           | unchanged                                           | Refuse: "Worktree <name> is being removed". The caller can retry after the removal.                                                                          |
| `crash_surviving`                  | `claim(any, e)`                                                             | reconciliation not finished                                 | unchanged                                           | Claims wait for reconciliation (A.5).                                                                                                                        |
| `held`, e `open`                   | `stop(c, e)`: close, handoff close, `closeUnclaimed`, `retain`, move source | —                                                           | e `stopping`                                        | Close the session. Then call a fresh `stopGroup` (SIGKILL to the process group) that is not a cached result.                                                 |
| e `stopping`                       | `exit_confirmed(c, e)`                                                      | `processGone()` is true, or the PID and start time are gone | e `done`                                            | `release(c, e)`. Release the lease of the epoch.                                                                                                             |
| e `stopping`                       | `exit_unconfirmed(c, e)`                                                    | process exists after the confirmation wait                  | e `unconfirmed`                                     | Keep the epoch and the lease. Count the attempt.                                                                                                             |
| e `unconfirmed`                    | `retry_due(c, e)`                                                           | attempts < 3                                                | e `stopping`                                        | Send a fresh SIGKILL to the process group, then wait for confirmation again. The waits are 1 s, 5 s and 30 s.                                                |
| e `unconfirmed`                    | `retry_due(c, e)`                                                           | attempts = 3                                                | e `stuck`                                           | Write `session_error`: "The <agent> process <pid> did not exit. Worktree <name> stays locked." Keep the lock.                                                |
| e `open`, `unconfirmed` or `stuck` | `process_gone(c, e)`                                                        | the daemon sees the exit (exit handler or a 30 s check)     | e `done`                                            | `release(c, e)`. Clear the `session_error` that the `stuck` state wrote.                                                                                     |
| `held` by c                        | `kill(c, retireWorkspace = true)`                                           | —                                                           | each epoch `stopping`, then `retiring` when S = {}  | Stop every epoch. `releaseSessionWorktree` runs only after S is empty. If an epoch is `stuck`, teardown returns the error and does not remove the directory. |
| `held` by c                        | `kill(c, retireWorkspace = false)`                                          | —                                                           | each epoch `stopping`, then `free`                  | Stop every epoch. The lock is deleted when S is empty. The directory stays.                                                                                  |
| `free` or `held` by c, S = {}      | `retire(c)`                                                                 | S = {}                                                      | `retiring`                                          | Set `retiring` and hold the lock as c.                                                                                                                       |
| `retiring`                         | `retire_done`                                                               | —                                                           | `free`                                              | Delete the lock file after the directory is gone.                                                                                                            |
| `held` by c, e `open`              | `move_source_stop(c, e)`                                                    | the move reaches the source stop                            | e `stopping`, then `done`                           | The source keeps the directory. The lock goes when S is empty. The destination claims its own key on its own machine.                                        |
| `held` by c, e `open`              | `move_abort(c, e)`                                                          | the move fails before the source stop                       | unchanged                                           | The source keeps running and keeps the lock.                                                                                                                 |
| any                                | `stopLocalSessionBackends`                                                  | —                                                           | unchanged                                           | This function stops tmux and app-server backends only. It must not read or change an owned lock. Owned stops go through the fenced move path.                |
| any held state                     | `daemon_stop`                                                               | —                                                           | each open epoch `stopping`; the lock stays on disk  | `closeAll` stops each epoch. A confirmed exit releases its epoch. An unconfirmed epoch stays in the lock for the next boot.                                  |
| any held state                     | `daemon_crash`                                                              | —                                                           | `crash_surviving`                                   | Memory is lost. The lock file and the detached provider process (`detached: true` in `packages/provider-adapter/src/provider-process.ts`) both survive.      |
| `crash_surviving`                  | `reconcile` (boot)                                                          | —                                                           | see A.5                                             | —                                                                                                                                                            |

### A.4 Reapers that do not own the worktree

Every path that removes, prunes or sweeps a worktree reads the lock through one function, `worktreeHeld(path)`, before it acts. A held key is never removed. The function canonicalizes the path with `realpath`. When the path does not exist, it canonicalizes the parent and appends the name.

| Site                                                                                      | Operation                               | Today                                                       | Change                                                                                            |
| ----------------------------------------------------------------------------------------- | --------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `apps/cli/src/daemon.ts:10310` `createWorktree`                                           | create for `start_session`              | No occupancy check. The default name is `session-<random>`. | Claim through the lock. The default name includes the conversation id (D6).                       |
| `apps/cli/src/worktreeLegacy.ts:127` `createWorktreeLegacy`                               | create                                  | Reuses an existing directory as success.                    | Callers claim first, so reuse is safe only for the holder.                                        |
| `apps/cli/src/workspace/lifecycle.ts:97` `acquireWorkspace`                               | create                                  | No occupancy check.                                         | Claim through the lock when a conversation asks. `cast ws acquire` claims with the CLI as holder. |
| `apps/cli/src/workspace/lifecycle.ts:517` `releaseWorkspace`                              | remove                                  | A per-name operation lock only.                             | Refuse when `worktreeHeld` is true.                                                               |
| `apps/cli/src/workspace/cli.ts` `cast ws destroy`                                         | remove                                  | Through `releaseWorkspace`.                                 | Covered by `releaseWorkspace`. Print the holder.                                                  |
| `apps/cli/src/worktreeGc.ts:311` `releaseSessionWorktree`                                 | remove                                  | String match on `/.codecast/worktrees/`.                    | Run only when the caller holds the lock in `retiring`.                                            |
| `apps/cli/src/worktreeGc.ts:416` `releaseTree`                                            | remove                                  | Reads git `locked` with a `pid`.                            | Also refuse when `worktreeHeld` is true.                                                          |
| `apps/cli/src/worktreeGc.ts:527` `releaseSessionMadeWorktrees`                            | remove                                  | Uses `realpath` for its own cwd only.                       | Refuse held keys.                                                                                 |
| `apps/cli/src/daemon.ts:26790` `reapOneTerminal`                                          | remove                                  | Path from the tmux pane cwd.                                | Through `releaseTree`.                                                                            |
| `apps/cli/src/daemon.ts:35742` `sweepHostDiskIfDue` → `apps/cli/src/hostDiskSweep.ts:132` | sweep                                   | String prefix match against live sessions.                  | Refuse held keys. The `rmSync` of move clones at `hostDiskSweep.ts:107` also checks.              |
| `apps/cli/src/land/prune.ts:146` `pruneTree`                                              | remove                                  | Reads git `locked`.                                         | Refuse held keys.                                                                                 |
| `apps/cli/src/workflow/runWorktree.ts` `restoreRunWorktree`, `releaseEndedRunTree`        | prune, create, remove                   | Checks process cwds.                                        | Refuse held keys.                                                                                 |
| `apps/cli/src/workflow/mergeScratch.ts`, `apps/cli/src/lineTrialBranch.ts`                | create, remove                          | No check.                                                   | Refuse held keys.                                                                                 |
| `apps/cli/src/workspace/pool/manager.ts`                                                  | `worktree remove --force`, then `rm`    | The `rm` path ignores git locks.                            | Refuse held keys before both.                                                                     |
| `packages/session-process/src/teardown.ts` `killConversationBackends`                     | remove through `releaseSessionWorktree` | Runs the removal when no error is caught.                   | Await the confirmed stop of every epoch. A `stuck` epoch is an error, and the directory stays.    |

### A.5 Reconciliation at boot

Before the daemon accepts a claim, it reads every lock file under the git common directories of its known project roots. For each lock:

1. If `retiring` is true, finish `releaseSessionWorktree`, then delete the lock.
2. For each epoch in S: if the PID is alive with the same start time, the epoch becomes `stopping` and the stop ladder of A.3 runs. The daemon reaps the process and does not adopt it, because the stdio pipes of the old process are gone. The server reopens the conversation at a new epoch. If the PID is not alive, or the epoch has no PID, the epoch leaves S.
3. If the directory is in `creating` and no epoch is alive, remove the partial directory and delete the lock.
4. Write the new `bootId`.

### A.6 Writers of occupancy and cwd today

| Site                                                                                             | Today                                                                                                          | Change                                                                                                  |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `apps/cli/src/execution/owned-worktree.ts:17` `activeWorktreeOwners`                             | In memory. The value is the conversation id.                                                                   | Delete. The lock file replaces it.                                                                      |
| `apps/cli/src/execution/owned-worktree.ts:40` `releaseOwnedWorktreeOccupancy`                    | Deletes every key of the conversation.                                                                         | Becomes `release(c, e)` for one key and one epoch.                                                      |
| `apps/cli/src/execution/owned-worktree.ts:46` `claimWorktreeOccupancy`                           | No epoch.                                                                                                      | Claim `(c, e)` with the rules of A.3.                                                                   |
| `apps/cli/src/execution/owned-worktree.ts:120` creation failure                                  | Releases every key of the conversation.                                                                        | `release(c, e)` for the failed key only.                                                                |
| `apps/cli/src/execution/codex-pilot-settings.ts:191`, `:238`                                     | Codex `start` and `reopen` claim.                                                                              | Claim `(c, e)`.                                                                                         |
| `apps/cli/src/execution/claude-owned-profile.ts:312`                                             | Claude `reopen` claims. It can throw after the claim.                                                          | Claim `(c, e)`. A later throw releases `(c, e)`.                                                        |
| `apps/cli/src/execution/codex-pilot-settings.ts:508` `ownedConversationCwds`                     | Keyed by conversation. The last writer wins.                                                                   | Key by `(c, e)`. Read the cwd from the lock.                                                            |
| `apps/cli/src/execution/codex-pilot-settings.ts:527` `forgetOwnedConversationCwd`                | Releases without waiting for the stop.                                                                         | Delete. Release follows the confirmed stop.                                                             |
| `apps/cli/src/execution/codex-owned-pilot.ts:189` `forgetConversation`                           | Forgets the cwd. It does not close the pilot.                                                                  | Only after every epoch of c is `done`.                                                                  |
| `apps/cli/src/execution/codex-owned-pilot.ts:415`, `:511`                                        | Record the cwd.                                                                                                | Write the PID into the lock on `open_ok`.                                                               |
| `apps/cli/src/execution/codex-pilot-cleanup.ts:390` `closeOwnedPilotSession`                     | Releases occupancy even when `stopped` is false.                                                               | Release `(c, e)` only when `stopped` is true. Otherwise start the retry ladder.                         |
| `apps/cli/src/execution/codex-owned-children.ts` `retain`, `closeConversation`, `closeUnclaimed` | Each close releases every key of the conversation.                                                             | Each close names its epoch.                                                                             |
| `apps/cli/src/execution/runtime-rail.ts:215` `forgetConversation`                                | Releases before it awaits `closeConversation`.                                                                 | Await the close of every epoch first. A `stuck` epoch is an error.                                      |
| `apps/cli/src/execution/runtime-rail.ts:392`                                                     | The current epoch is not ready and there is no handoff. It forgets the conversation while a child can be live. | Stop the child epoch first.                                                                             |
| `apps/cli/src/execution/runtime-rail.ts:505` handoff failure → `closeUnclaimed(successor)`       | Releases the claim of the current epoch too.                                                                   | Releases the successor epoch only.                                                                      |
| `apps/cli/src/execution/fenced-handoff.ts` `driver.stop(current)`                                | Releases the successor's claim.                                                                                | Releases the current epoch only.                                                                        |
| `packages/provider-adapter/src/provider-process.ts:96` `stopGroup`                               | Caches a `kill-failed` result forever.                                                                         | Each retry sends a fresh kill. Only a confirmed exit is cached.                                         |
| `packages/provider-adapter/src/claude-sdk-session.ts:459` owned Claude session                   | No `processGone` and no PID.                                                                                   | Expose `processGone` and `getProcessId`, as `packages/provider-adapter/src/app-server-session.ts` does. |
| `apps/cli/src/execution/codex-pilot-cleanup.ts` `closeOwnedProvider`                             | For Claude, `stopped` depends only on the close status.                                                        | Use `processGone` for both agents.                                                                      |

---

## Part B. The version gate and the boot registration

### B.1 Gate states for each agent

Each agent (`claude`, `codex`) has its own gate, its own backoff and its own binary record. The single `retryAfter` and `retryDelayMs` in `OwnedProfileSet` (`apps/cli/src/execution/driver.ts`) become one record for each agent. The `complete` flag goes away.

| State                                          | Meaning                                                                        | New launches                                         |
| ---------------------------------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------- |
| `unknown`                                      | No probe has settled for the current binary.                                   | Fail visibly: "Checking the <agent> version".        |
| `probing(stamp)`                               | A probe runs for the binary with that `(mtime, inode)` stamp.                  | Fail visibly: "Checking the <agent> version".        |
| `supported(v, stamp)`                          | The version is in range.                                                       | Allowed when the stamp at launch equals `stamp`.     |
| `unsupported(reason, v, stamp)`                | Too old, too new, or output that cannot be parsed (D3).                        | Fail visibly with the reason.                        |
| `failed(reason, settledAt, retryAfter, delay)` | The binary is missing, the probe timed out, or it exited with a non-zero code. | Fail visibly with the reason (D2). No tmux fallback. |

The rule of the backoff: `retryAfter >= settledAt + delay`. `settledAt` is the clock when the probe settles, not when it starts. `delay` starts at 5 s, doubles on each failure, and stops at 60 s. A success or an unsupported result resets the delay of that agent only.

The stamp is `(mtime, inode)` of the resolved binary path (after `realpath`, so that a version manager that changes a symlink also changes the stamp). If the file is not there, the stamp is `missing`.

### B.2 Gate events

| State                                | Event                           | Guard                                         | Next state                                    | Effect                                                                                                         |
| ------------------------------------ | ------------------------------- | --------------------------------------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `unknown`                            | `probe_due`                     | not stopped                                   | `probing(stamp)`                              | Read the stamp. Start `runVersion` with an abort controller that the daemon owns.                              |
| `failed`                             | `probe_due`                     | `now >= retryAfter` of this agent             | `probing(stamp)`                              | The same.                                                                                                      |
| `probing`                            | `settle_supported(v)`           | not stopped                                   | `supported(v, stamp)`                         | Mark the registration dirty.                                                                                   |
| `probing`                            | `settle_unsupported(reason, v)` | not stopped; too old, too new or cannot parse | `unsupported(reason, v, stamp)`               | Mark the registration dirty.                                                                                   |
| `probing`                            | `settle_failed(reason)`         | not stopped; missing, non-zero exit           | `failed(reason, now, now + delay, 2 × delay)` | Mark the registration dirty. Arm a timer for `retryAfter`.                                                     |
| `probing`                            | `probe_timeout`                 | 10 s since the start                          | `failed(timeout, …)`                          | Kill the probe's process group. Then as `settle_failed`.                                                       |
| `probing`                            | `daemon_stop`                   | —                                             | `unknown`                                     | Abort the probe and kill its process group. A settle that arrives later changes nothing and registers nothing. |
| `supported`, `unsupported`, `failed` | `binary_changed`                | the stamp differs from the recorded stamp     | `unknown`                                     | Clear the backoff of this agent. Then `probe_due` runs at once.                                                |
| `supported(v, stamp)`                | `launch`                        | the stamp at launch equals `stamp`            | unchanged                                     | Start the provider.                                                                                            |
| `supported(v, stamp)`                | `launch`                        | the stamp differs                             | `unknown`                                     | Fail the launch visibly. Re-probe. Live sessions continue.                                                     |
| `failed`                             | `work_feed_update` or timer     | `now < retryAfter`                            | unchanged                                     | None.                                                                                                          |

The daemon reads the stamp at each probe, at each launch, and on each work feed update. That gives the recovery after an upgrade without a restart (D4).

The parser (`apps/cli/src/execution/owned-agent-version.ts`): output that has no version token, or a token that is not semver, is `unsupported` with the reason `unparseable`. Today the first case is `failed` with the reason `unreadable`, and the second is `unsupported` with `version-too-old`. A non-zero exit is `failed` with `probe-error`.

### B.3 Boot registration

The daemon keeps a registration state next to the gates:

| State            | Meaning                                                                      |
| ---------------- | ---------------------------------------------------------------------------- |
| `clean(seq)`     | The server row matches the gates. `seq` is the last accepted sequence.       |
| `boot_dirty`     | The gates changed, or the last `registerBoot` failed. A registration is due. |
| `in_flight(seq)` | A `registerBoot` with `seq` is in flight.                                    |

Each registration carries `(boot_number, n)`. The server gives a new boot id a `boot_number` one higher than the highest it has stored for the device. `n` counts the registrations of one boot. The server accepts a registration only when `(boot_number, n)` is higher than the stored pair. It refuses an older pair with `stale_boot`. A daemon that receives `stale_boot` stops its owned runtime, because a newer daemon owns the device.

The row stores one status for each agent: `owned`, `unsupported(message)`, `failed(message)`. The `failed` status is new. It lets the server fail a launch visibly instead of falling back to tmux.

| State          | Event                            | Next state       | Effect                                                                                               |
| -------------- | -------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------- |
| any            | a gate settles to a new status   | `boot_dirty`     | —                                                                                                    |
| `boot_dirty`   | `register`                       | `in_flight(seq)` | Send the statuses of both agents.                                                                    |
| `in_flight(s)` | `accepted(s)`                    | `clean(s)`       | Refresh the work feed subscription with the new `owned_agents`.                                      |
| `in_flight(s)` | `failed` (network, server error) | `boot_dirty`     | Retry with backoff: 1 s, doubling, at most 60 s. Launches use the last accepted statuses until then. |
| `in_flight(s)` | `stale_boot`                     | stopped          | Stop the owned runtime. Do not retry.                                                                |
| any            | `daemon_stop`                    | stopped          | Send nothing more.                                                                                   |

**Launches never enroll against a stale registration.** The server enrolls an owned launch only when the row says `owned` for the agent and the boot id of the row is current. The daemon checks its own gate again when it claims the start (`launch` in B.2). If the gate is not `supported` with the same stamp, the daemon fails the start visibly and marks the registration dirty.

### B.4 Server launch policy

| Row status for the agent                   | `createSession` result                                                                     |
| ------------------------------------------ | ------------------------------------------------------------------------------------------ |
| `owned`                                    | Enroll the owned launch.                                                                   |
| `unsupported(message)`                     | `status: completed`, `session_error: "Owned launch failed: <message>"`. No daemon command. |
| `failed(message)`                          | The same, with the probe message. The message says that the daemon retries the check.      |
| no status (no row, or no registration yet) | The same, with "The daemon on <machine> has not reported its agents yet".                  |

`apps/server/convex/lib/fenced-session-launch.state.ts:68-78` returns `skipped` today when the boot does not own the agent, and `skipped` reaches `enqueueStartSession` (the tmux launch). The build pass deletes that path.

`flagUnownedBootSessions` (`apps/server/convex/lib/unowned-boot.state.ts`) writes a message for each status. A `failed` status says that the check is retrying. It does not say "restart the daemon". The next accepted registration clears the message.

### B.5 Gate and registration sites today

| Site                                                                                    | Today                                                                             | Change                                                                  |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `apps/cli/src/execution/driver.ts:251` `OwnedProfileSet` fields                         | One `retryAfter` and one `retryDelayMs` for all agents. A `complete` flag.        | A record for each agent. No `complete`.                                 |
| `apps/cli/src/execution/driver.ts:304` `checkVersions(now)`                             | `retryAfter = now + delay`, with `now` from before the probe.                     | Read the clock at settlement.                                           |
| `apps/cli/src/execution/driver.ts:363` `admit`                                          | `unsupported` is terminal for the process.                                        | Re-probe on `binary_changed`.                                           |
| `apps/cli/src/execution/owned-agent-version.ts:61` `runVersion`                         | The abort controller is internal. Only the 10 s timeout cancels it.               | Take the daemon's signal. `daemon_stop` aborts it.                      |
| `apps/cli/src/execution/owned-agent-version.ts:89` `classify`                           | Non-zero exit → `failed/unreadable`.                                              | Non-zero exit → `failed/probe-error`.                                   |
| `apps/cli/src/execution/owned-agent-version.ts:136` the version token                   | No token → `failed`. Bad semver → `unsupported/version-too-old`.                  | Both → `unsupported/unparseable`.                                       |
| `apps/cli/src/execution/runtime-rail.ts:164` `start`                                    | The only `registerBoot` call.                                                     | Registration state of B.3.                                              |
| `apps/cli/src/execution/runtime-rail.ts:260` `processWorkUpdate`                        | Calls `checkVersions` but never registers again.                                  | Read the stamps. Register when dirty.                                   |
| `apps/cli/src/execution/runtime-rail.ts:201` `stop`                                     | Waits for an in-flight probe.                                                     | Abort the probe.                                                        |
| `apps/cli/src/execution/drivers/start-fenced-runtime.ts` `keepStartingFencedRuntime`    | Retries the whole `start` when `registerBoot` throws, and probes again each time. | `start` succeeds with `boot_dirty`. The registration retries by itself. |
| `apps/cli/src/execution/convexControlPlane.ts` `registerBoot`                           | Sends `owned_agents` and `unsupported_agents`.                                    | Send the status of each agent and `(boot_number, n)`.                   |
| `apps/server/convex/executionBindings.ts` `registerExecutionDaemonBoot`                 | Checks the device.                                                                | Also checks the sequence.                                               |
| `apps/server/convex/lib/execution-daemon.state.ts:96` `registerExecutionDaemonBootInDb` | Patches the row with no sequence check. An older boot overwrites a newer one.     | Refuse an older `(boot_number, n)` with `stale_boot`.                   |
| `apps/server/convex/lib/fenced-session-launch.state.ts:68` and `:196`                   | `skipped` → tmux.                                                                 | Policy of B.4.                                                          |
| `apps/server/convex/lib/unowned-boot.state.ts` `flagUnownedBootSessions`                | Calls a timeout an unsupported install.                                           | A message for each status.                                              |
| `apps/server/convex/lib/execution-work.feed.ts`                                         | Uses the handshake's `owned_agents` when the boot id matches.                     | No change. The refreshed subscription carries the new list.             |

---

## Part C. The account environment

### C.1 The builder

One function, `ownedProviderEnv(agent, account)`, makes the environment of every owned provider process and every owned probe. It runs in this order:

1. Copy `process.env`.
2. Remove the variables in C.2.
3. Remove the agent session markers (`AGENT_SCRUBBED_ENV_VARS` and `AGENT_LAUNCH_UNSET_ENV` in `apps/cli/src/agentEnv.ts`).
4. Set `PATH` from `agentSpawnPath()` and set `STABLE_ENV_MODE=off`.
5. Apply the account spec of the session, and nothing else.

`openOwnedProvider` in `apps/cli/src/execution/codex-pilot-cleanup.ts` calls the builder and passes the result to `createProviderAdapter`. `packages/provider-adapter/src/provider-process.ts` and `packages/provider-adapter/src/claude-sdk-session.ts` use only the `env` they receive. They do not read `process.env`.

### C.2 Variables that the builder removes

| Group                   | Variables                                                                                                                                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AWS                     | every `AWS_*`                                                                                                                                                                                           |
| Claude cloud backends   | every `ANTHROPIC_BEDROCK_*`, `ANTHROPIC_VERTEX_*`, `ANTHROPIC_FOUNDRY_*`; every `CLAUDE_CODE_USE_*`; `CLAUDE_CODE_SKIP_BEDROCK_AUTH`, `CLAUDE_CODE_SKIP_VERTEX_AUTH`, `CLAUDE_CODE_SKIP_FOUNDRY_AUTH`   |
| Google                  | `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_CLOUD_PROJECT`, `CLOUD_ML_REGION`                                                                                                                             |
| Azure                   | every `AZURE_OPENAI_*`                                                                                                                                                                                  |
| Claude auth and routing | `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_CUSTOM_HEADERS`, `CLAUDE_CONFIG_DIR`, `CLAUDE_SECURESTORAGE_CONFIG_DIR`, `CODECAST_CC_ACCOUNT` |
| Claude model routing    | `ANTHROPIC_MODEL`, `ANTHROPIC_SMALL_FAST_MODEL`, `ANTHROPIC_DEFAULT_OPUS_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL`, `ANTHROPIC_DEFAULT_HAIKU_MODEL`, `CLAUDE_CODE_SUBAGENT_MODEL`                        |
| OpenAI and Codex        | `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_API_BASE`, `OPENAI_ORG_ID`, `OPENAI_ORGANIZATION`, `OPENAI_PROJECT_ID`, `CODEX_API_KEY`, `CODEX_HOME`, `CODECAST_CODEX_HOME`                               |

The builder keeps `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY` (both cases), `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR` and `REQUESTS_CA_BUNDLE`.

### C.3 The account spec

| Agent  | Pinned account                                                                                                             | No pinned account (D1)                                                                                                                         |
| ------ | -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude | `launchAccountEnv` in `apps/cli/src/ccAccounts.ts` gives `unset`, `files` and `env`. The builder applies them.             | The daemon resolves the active login to its account and calls `launchAccountEnv` for it. The keychain login is an explicit spec with no files. |
| Codex  | `resolveCodexAccount` in `apps/cli/src/codexAccounts.ts` gives the account home. The builder sets `CODEX_HOME` to it (D8). | The daemon resolves the active Codex login to its home, the same way.                                                                          |

A credential file that is empty or has no `export` line fails the launch with a terminal `OwnedOpenError`. An account home that does not exist fails the launch the same way.

### C.4 Census of environment sites, with a decision for each

| Site                                                                                                                                                 | Launches                              | Path   | Strips today                                     | Decision                                                                           |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- | ------ | ------------------------------------------------ | ---------------------------------------------------------------------------------- |
| `apps/cli/src/execution/codex-pilot-cleanup.ts` `openOwnedProvider`                                                                                  | owned Claude and Codex                | owned  | session markers only (the daemon scrubs at load) | Call the builder.                                                                  |
| `packages/provider-adapter/src/provider-process.ts:119` `ownProviderProcess`                                                                         | the provider child                    | owned  | none; falls back to `process.env`                | Require `env`. No fallback.                                                        |
| `packages/provider-adapter/src/claude-sdk-session.ts:96`                                                                                             | owned Claude                          | owned  | three session markers                            | Start from the `env` it receives.                                                  |
| `apps/cli/src/execution/codex-owned-pilot.ts:410` start                                                                                              | owned Codex and Claude                | owned  | passes no account                                | Pass the account spec.                                                             |
| `apps/cli/src/execution/claude-owned-profile.ts:332` reopen                                                                                          | owned Claude                          | owned  | the account `unset` list                         | Pass the account spec to the builder.                                              |
| `apps/cli/src/execution/owned-launch-env.ts`                                                                                                         | overlay only                          | owned  | the account `unset` list                         | Becomes the account part of the builder. Empty files fail closed.                  |
| `apps/cli/src/execution/owned-agent-version.ts:66` `runVersion`                                                                                      | `claude --version`, `codex --version` | owned  | daemon scrub only                                | Call the builder with no account.                                                  |
| `apps/cli/src/agentPreflight.ts:208` `preflightAgents`                                                                                               | version and smoke checks              | probe  | a short drop list                                | Call the builder with no account.                                                  |
| `apps/cli/src/codexUsage.ts:303` `fetchRateLimitsViaAppServer`                                                                                       | `codex app-server` rate probe         | probe  | none; sets `CODEX_HOME`                          | Call the builder with the Codex account.                                           |
| `apps/cli/src/ccAccounts.ts:1628` `probeSecureStorageSupport`                                                                                        | `claude auth status`                  | probe  | none                                             | Call the builder with the account it checks.                                       |
| `apps/cli/src/index.ts` account login                                                                                                                | `claude auth login`                   | user   | none                                             | Keep. A person runs it in their own shell.                                         |
| `apps/cli/src/codex-app-server.ts:982` `spawnProcess`                                                                                                | non-owned `codex app-server`          | legacy | daemon scrub                                     | Legacy. Remove with the legacy launchers (open question Q1).                       |
| `apps/cli/src/claudeSdk/client.ts:396` `launchSdkHost`                                                                                               | the old Claude SDK host               | legacy | daemon scrub                                     | Legacy. Remove with the legacy launchers (Q1).                                     |
| `apps/cli/src/claudeWrapper.ts:461`                                                                                                                  | Claude in the tmux fallback           | legacy | none                                             | Legacy. D2 removes the fallback, so this site goes with it.                        |
| `apps/cli/src/daemon.ts:29677`, `:32495`; `apps/cli/src/daemon-commands/start-session.ts:640`; `apps/cli/src/daemon-commands/resume-fallback.ts:527` | Claude and Codex in tmux              | legacy | `env -u` of the session markers                  | Legacy. Remove with the legacy launchers (Q1).                                     |
| `apps/cli/src/tmux.ts`                                                                                                                               | the tmux server                       | legacy | daemon scrub                                     | Legacy. Remove with the legacy launchers (Q1).                                     |
| `apps/cli/src/workspace/hooks.ts:106`, `apps/cli/src/workspace/setup.ts:71`                                                                          | workspace hooks and setup scripts     | user   | none                                             | Keep. These are the person's scripts, not agents. They can need cloud credentials. |
| `apps/cli/src/agentReviewsHost.ts:183`, `apps/cli/src/subscriptionCall.ts:97`                                                                        | review agents, bare Claude calls      | other  | their own allow and drop lists                   | Keep. Not an owned launch.                                                         |
| `apps/cli/src/index.ts` daemon start, `apps/cli/src/workers/invocation.ts`                                                                           | the daemon, cast workers              | root   | `scrubAgentEnv`                                  | Keep. The builder does not depend on it.                                           |

---

## Part D. Coverage per cell

"Model" names the TLA+ action or rule. "Trace" names a test in Part F. "Build pass" is a test that the build pass adds with the code.

| Cell                                                          | Model                                                                       | Trace                                                  |
| ------------------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------ |
| A `claim` contention in `held`, `creating`, `missing_on_disk` | `Claim`, `NoDualConversation`                                               | build pass                                             |
| A `claim` in `retiring`                                       | `Claim`, `PinRetiring` mutation                                             | build pass                                             |
| A stale epoch reopen                                          | `Claim`, `RefuseStale` mutation                                             | build pass                                             |
| A epoch handoff, successor fails to open                      | `OpenFail`, `EpochSet` mutation                                             | F1                                                     |
| A `create_failed`                                             | `CreateFail`                                                                | F2                                                     |
| A unresolvable git root                                       | none                                                                        | F3                                                     |
| A `exit_unconfirmed`, retry, `stuck`                          | `KillUnconfirmed`, `RetryKill`, `Escalate`, `UnconfirmedSettles`            | F4 (release on unconfirmed), F6 (Claude `processGone`) |
| A `daemon_crash`, `reconcile`                                 | `Crash`, `Boot`, `Reconcile`, `PersistLock` and `ReconcileOnBoot` mutations | F5                                                     |
| A `process_gone`                                              | `ProcessExits`, `ObserveGone`, `DeadLockReleased`                           | build pass                                             |
| A `kill` with and without retire                              | `BeginRetire`, `FinishRetire`, `RetireWaits` mutation                       | build pass                                             |
| A non-owned reapers                                           | `Reap`, `ReapersRespectLock` mutation                                       | build pass                                             |
| A `missing_on_disk` reopen                                    | `UserDeletes`, then `Claim`                                                 | build pass                                             |
| A move, abort, `stopLocalSessionBackends`, `daemon_stop`      | covered as `BeginStop` and `Crash`                                          | build pass                                             |
| B backoff from settlement                                     | `BackoffFromSettlement`, `FromSettlement` mutation                          | F8                                                     |
| B backoff for each agent                                      | `PerAgentBackoff` mutation                                                  | build pass                                             |
| B `daemon_stop` cancels the probe                             | `DaemonStop`, `CancelOnStop` mutation                                       | build pass                                             |
| B probe settles                                               | `ProbeTimesOut`, `ProbeSettles`                                             | build pass                                             |
| B `binary_changed`, launch stamp check                        | `BinaryChanges`, `NoticeChange`, `Launch`, `BinaryCheck` mutation           | build pass                                             |
| B `registerBoot` failure → `boot_dirty`                       | `Lose`, `RetryOnFailure` mutation, `ServerConverges`                        | build pass (daemon); F10 covers the server             |
| B older boot overwrites newer                                 | `Deliver`, `MonotonicSeq` mutation                                          | F9                                                     |
| B enroll against a stale row                                  | `Enroll`, `DaemonRecheck` mutation                                          | build pass                                             |
| B failed probe falls back to tmux                             | none (the policy is a table)                                                | F10                                                    |
| C polluted `process.env` reaches the child                    | none                                                                        | F7                                                     |
| C Codex account → `CODEX_HOME`                                | none                                                                        | build pass                                             |

## Part E. TLA+ models

Run `JAVA_HOME=/opt/homebrew/opt/openjdk bun tests/models/run-models.ts`. Every configuration below is registered in `tests/models/expectations.json`. Each mutation configuration sets one guard to `FALSE` and must produce the named counterexample.

**`OwnedWorktreeOccupancy`** (2 conversations, 2 epochs, 1 stop retry, 2 boots). Invariants: `TypeOK`, `NoDualConversation`, `LockCoversLive`, `EpochCovered`, `NoRemoveWhileLive`, `NoStaleOpen`. Properties under weak fairness: `UnconfirmedSettles` (an unconfirmed stop ends in `done` or `stuck`), `DeadLockReleased` (the epoch of a dead process leaves the lock).

| Configuration                                  | Guard removed                | Result                                                                                                                                                      |
| ---------------------------------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `owned-worktree-occupancy`                     | none                         | holds, 16,766 states                                                                                                                                        |
| `owned-worktree-occupancy-single-epoch`        | the lock holds one epoch     | `LockCoversLive`, then `NoDualConversation`. The trace: claim, open, claim the successor, the successor fails to open, the lock is free while epoch 1 runs. |
| `owned-worktree-occupancy-memory-lock`         | the lock is in memory        | `LockCoversLive`, then `NoDualConversation` after a crash                                                                                                   |
| `owned-worktree-occupancy-no-stop-retry`       | no retry and no escalation   | `UnconfirmedSettles`                                                                                                                                        |
| `owned-worktree-occupancy-no-reconcile`        | no reconciliation at boot    | `DeadLockReleased`                                                                                                                                          |
| `owned-worktree-occupancy-unpinned-retire`     | claims allowed in `retiring` | `NoRemoveWhileLive`                                                                                                                                         |
| `owned-worktree-occupancy-early-retire`        | retire while epochs are live | `NoRemoveWhileLive`                                                                                                                                         |
| `owned-worktree-occupancy-reaper-ignores-lock` | reapers ignore the lock      | `NoRemoveWhileLive`                                                                                                                                         |
| `owned-worktree-occupancy-stale-reopen`        | stale epochs are not refused | `NoStaleOpen`                                                                                                                                               |

**`OwnedVersionGate`** (2 agents, time 0 to 4, delay 2, 1 binary change). Invariants: `TypeOK`, `RespectsBackoff`, `BackoffFromSettlement` (`retryAfter >= settledAt + delay`, with `minNext` as `settledAt + delay`), `NoSettleAfterStop`, `NoLaunchOnChangedBinary`. Property: `ProbeSettles`.

| Configuration                            | Guard removed                         | Result                                                                                              |
| ---------------------------------------- | ------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `owned-version-gate`                     | none                                  | holds, 201,099 states                                                                               |
| `owned-version-gate-backoff-from-start`  | backoff measured from the probe start | `BackoffFromSettlement`, then `RespectsBackoff`                                                     |
| `owned-version-gate-shared-backoff`      | one backoff for all agents            | `BackoffFromSettlement`, then `RespectsBackoff`. A success of one agent resets the other's backoff. |
| `owned-version-gate-probe-outlives-stop` | `daemon_stop` does not cancel         | `NoSettleAfterStop`                                                                                 |
| `owned-version-gate-no-timeout`          | no probe timeout                      | `ProbeSettles`                                                                                      |
| `owned-version-gate-no-binary-check`     | no stamp check at launch              | `NoLaunchOnChangedBinary`                                                                           |

**`OwnedBootRegistration`** (1 status change, 1 lost message, 2 boots, messages delivered in any order). Invariants: `NoRegression`, `NoStaleEnroll`. Property: `ServerConverges` (eventually the row always equals the daemon's statuses).

| Configuration                         | Guard removed                                   | Result              |
| ------------------------------------- | ----------------------------------------------- | ------------------- |
| `owned-boot-registration`             | none                                            | holds, 1,371 states |
| `owned-boot-registration-no-sequence` | the server accepts any order                    | `NoRegression`      |
| `owned-boot-registration-no-retry`    | a failed `registerBoot` counts as registered    | `ServerConverges`   |
| `owned-boot-registration-no-recheck`  | the daemon does not check its gate at the start | `NoStaleEnroll`     |

What the models leave out: the content of the lock file, the PID start time, the retry waits, the server launch policy table, and the environment. The traces and the build-pass tests cover them.

## Part F. Fault-injection traces

The CLI traces are in `apps/cli/src/execution/owned-launch-faults.test.ts`. The server traces are in `apps/server/convex/owned-launch-faults.test.ts`. Each one is a `test.failing` with the target assertion. Each one was run as a plain `test` to confirm that it fails for the reason in the last column, and not for a setup error.

| #   | Test                                                                        | Fault injected                                                                  | Observed today                                                                                |
| --- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| F1  | epoch handoff: closing the unclaimed successor keeps the live epoch's claim | Epoch 2 is claimed, then released as `closeUnclaimed` does.                     | A second conversation claims the worktree while epoch 1 holds it.                             |
| F2  | creation failure releases only the epoch that failed to create              | A second claim of the same conversation fails to create (not a git repository). | The failure releases the first key too. A second conversation claims it.                      |
| F3  | an unresolvable git root fails by name                                      | The project path is not a git repository.                                       | The git root falls back to the project path. The error is `fatal: not a git repository`.      |
| F4  | unconfirmed stop keeps the worktree held for the conversation               | `close` returns `failed` and `dispose` throws.                                  | `stopped` is false, but the occupancy is released. A second conversation claims the worktree. |
| F5  | daemon crash: the held worktree carries an on-disk lock naming its holder   | A held worktree and a detached child process.                                   | `git worktree list --porcelain` shows no `locked` line. Only memory holds the claim.          |
| F6  | owned Claude exposes processGone and its pid for stop confirmation          | Open the fake owned Claude through `openOwnedProvider`.                         | `processGone` and `getProcessId` are `undefined`.                                             |
| F7  | a polluted daemon env never reaches the owned provider child                | `process.env` has 21 cloud, auth and routing variables and `HTTPS_PROXY`.       | All 21 variables reach the child.                                                             |
| F8  | a slow failed probe measures its backoff from settlement                    | The probe settles 10 s after it starts.                                         | The backoff ended before the probe settled. A check 4,999 ms after settlement probes again.   |
| F9  | a late registration from an older boot leaves the newer boot registered     | Register boot 1, boot 2, then boot 1 again.                                     | The row names boot 1.                                                                         |
| F10 | a failed probe fails new launches visibly instead of starting tmux          | Register a boot that owns no agent (a failed probe reports nothing).            | One `start_session` daemon command (the tmux launch). No `session_error`.                     |

## Open questions

| #   | Question                                                                                                                            | Recommended answer                                                                                                                                                                                                         |
| --- | ----------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1  | No open pull request removes the legacy tmux and old SDK launchers. Which pull request removes them?                                | D2 removes the tmux fallback in this pull request. Remove `apps/cli/src/claudeWrapper.ts:461` here. Open one follow-up pull request for the other legacy launchers in C.4. Until it merges, they keep their current scrub. |
| Q2  | Should the lock file and `git worktree lock` both exist?                                                                            | Yes. The file is the authority, because it exists before the directory does. The git lock is written from the file, so that git and `releaseTree` refuse the tree.                                                         |
| Q3  | Should a launch during a re-probe (`unknown` or `probing`) wait for the probe instead of failing?                                   | Fail visibly. The window is at most 10 s, and a wait in the server needs a new queued state.                                                                                                                               |
| Q4  | Pull request #397 also changes the stop, interrupt and restart path of owned sessions. Does it overlap with the stop ladder in A.3? | Check #397 before the build pass. If it changes `closeOwnedProvider` or `stopGroup`, build the stop ladder on top of it.                                                                                                   |
