# Owned agent launch: worktree locks, the version gate, and the account environment

This document specifies three parts of the owned launch path for Claude and Codex:

- **Part A.** The worktree lock. It records which conversation and which epochs occupy a worktree. It survives a daemon crash.
- **Part B.** The version gate of each agent, the boot protocol between the daemon and the server, and the server's launch policy.
- **Part C.** The environment of every owned provider process.

Each part gives the states, the events, a census of the code that writes the state today, and the change that each site needs. Part D maps each cell to its model or test. Part E lists the TLA+ models in `tests/models`. Part F lists the fault-injection traces. A trace is a `test.failing` that states the target behavior and fails today for the reason given in its row. The build pass changes each `test.failing` to `test`.

Rules for the build pass: one system, no fallback, no backward compatibility, no code comments, kebab-case file names.

## Settled decisions

| #   | Decision                                                                                                                                                                                                                                                                                                                                       |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | A session with no pinned account uses the machine's active login. The daemon resolves that login to an explicit account spec. The child never inherits an account from the daemon environment.                                                                                                                                                 |
| D2  | A failed probe (missing binary, timeout, probe error) makes new launches of that agent fail visibly. There is no tmux fallback.                                                                                                                                                                                                                |
| D3  | Version output that the gate cannot parse is `unsupported`. A non-zero exit or a timeout is `failed`. Each agent has its own backoff.                                                                                                                                                                                                          |
| D4  | The gate records the binary's mtime and inode at each probe and compares them at each launch. An upgrade recovers without a restart. A downgrade or a removal stops new launches. Live sessions continue. A change makes the daemon register again. `unsupported` is not terminal for a boot.                                                  |
| D5  | Each held worktree has a lock on disk. The daemon reconciles the locks at boot. An unconfirmed stop gets bounded retries, each with a fresh SIGKILL to the process group. Owned Claude exposes `processGone` and the PID. A process that survives every retry gets a visible `session_error`, and the lock stays.                              |
| D6  | A name that another conversation holds fails visibly. A default name includes the conversation id.                                                                                                                                                                                                                                             |
| D7  | The environment strips every cloud billing, auth and routing variable, keeps proxy and TLS, and then applies the account spec and nothing else.                                                                                                                                                                                                |
| D8  | Codex accounts work like Claude accounts: `resolveCodexAccount` gives the home, and the builder sets `CODEX_HOME`.                                                                                                                                                                                                                             |
| D9  | The server allocates boot numbers in an idempotent `startExecutionDaemonBoot(ownerDeviceId, daemonBootId)` step. The daemon calls it at startup before it probes, and registers a `probing` status for each agent at once. Every backoff and retry timer uses the monotonic clock (`performance.now()`).                                       |
| D10 | A downgrade or removal during a boot keeps live sessions. A `ready` binding whose `daemon_boot_id` is the current boot stays in the work feed whatever the agent's status. `flagUnownedBootSessions` skips sessions that are open on the current boot. Only fresh enrollment and new-epoch starts need the status `owned`.                     |
| D11 | `enqueueStartSession` stays only for remote hosts, wake-on-use cloud hosts, and agents that are not owned. An online local device with no boot row, or an owned agent that is `probing`, `unsupported` or `failed`, fails visibly. An offline local device fails with an offline message.                                                      |
| D12 | A live process in state `D` or `U` keeps its lock. A zombie (`Z` in `ps -o stat=`) counts as dead. The stop ladders at boot run asynchronously for each key, so a stuck key never blocks the boot or other keys. An operator force-unlock command, which the build adds, is the escape.                                                        |
| D13 | Two functions build the environment: `scrubProviderEnv(baseEnv)` and `ownedProviderEnv(agent, account, extraEnv)` (C.1). `preflightAgents` and `probeSecureStorageSupport` use only `scrubProviderEnv`. Removal uses `delete`, never `undefined`.                                                                                              |
| D14 | A lock records `deviceId`, `osBootId` and a process start time that does not depend on the locale. Reconciliation never touches a lock from another device. Writes are exclusive creates or locked compare-and-swap renames. Corrupt JSON fails closed. Keys are lowercased on a case-insensitive filesystem. One daemon runs on each machine. |

---

## Part A. The worktree lock

### A.1 The key

The key of a worktree is the canonical path of its directory:

1. Resolve the git root: `git rev-parse --show-toplevel` in the project path, then `realpath`. If git fails, the launch fails: "Cannot resolve the git root of <projectPath>: <git message>". Today `resolveGitRoot` in `apps/cli/src/execution/owned-worktree.ts` returns the project path when git fails. The build pass deletes that fallback.
2. The directory is `<git root>/.codecast/worktrees/<name>`. When it exists, take its `realpath`. When it does not exist, take the `realpath` of the parent and append the name.
3. On a case-insensitive filesystem, lowercase the key. The daemon probes this once for each git root and keeps the answer in memory for the boot: it creates `<git common dir>/codecast-locks/.case-<random>`, checks whether the uppercase spelling of that name exists with `stat`, and deletes the file.

`worktreeHeld(path)` computes the key the same way. Every reaper in A.5 calls it.

### A.2 The lock file

Path: `<git common dir>/codecast-locks/<sha256 of key>.json`. `<git common dir>` comes from `git rev-parse --git-common-dir`, made absolute.

| Field            | Type                               | Meaning                                                                                                           |
| ---------------- | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `path`           | string                             | The key.                                                                                                          |
| `phase`          | `creating` \| `held` \| `retiring` | The state of the key on disk (A.3).                                                                               |
| `conversationId` | string                             | The holder.                                                                                                       |
| `epochs`         | `[{ epoch, pid?, pidStart? }]`     | The epochs that may have a provider process in the worktree. `pid` and `pidStart` are set when the process opens. |
| `maxEpoch`       | number                             | The highest epoch this conversation has claimed on this key. A claim of an epoch at or below it is stale.         |
| `deviceId`       | string                             | The device id of the daemon that wrote the lock.                                                                  |
| `osBootId`       | string                             | The operating system's boot id when the lock was written.                                                         |
| `bootId`         | string                             | The daemon boot that wrote the lock last.                                                                         |
| `generation`     | number                             | Starts at 1. Each update adds 1.                                                                                  |

**Process identity.**

| Value      | macOS                                                                  | Linux                                                      |
| ---------- | ---------------------------------------------------------------------- | ---------------------------------------------------------- |
| `osBootId` | `sysctl -n kern.boottime`, the `sec` value                             | `/proc/sys/kernel/random/boot_id`                          |
| `pidStart` | `ps -o lstart= -p <pid>` run with `LC_ALL=C` and `TZ=UTC`, as a string | field 22 (start time in clock ticks) of `/proc/<pid>/stat` |
| state      | `ps -o stat= -p <pid>`, first letter                                   | field 3 of `/proc/<pid>/stat`                              |

A recorded process is **alive** when all of these hold: `osBootId` equals the current boot id, a process with `pid` exists, its start time equals `pidStart`, and its state is not `Z`. A process in state `D` or `U` is alive.

**Writes.**

- **Create:** open the file with `O_CREAT | O_EXCL` (Node flag `wx`), write the JSON with `generation: 1`, `fsync` the file, `fsync` the directory. If the file exists, the claim follows the rules for the existing lock.
- **Update:** take an exclusive `flock` on `<sha256>.flock` in the same directory. Read the lock. Check that `generation` equals the generation the writer last read and that `bootId` equals the writer's boot id (reconciliation is the only writer that changes `bootId`). Write `<sha256>.json.tmp-<pid>-<random>`, `fsync` it, `rename` it over the lock, `fsync` the directory, release the `flock`. A failed check aborts the write, and the caller re-reads.
- **Delete:** under the `flock`, check `generation` and `bootId`, then `unlink`, then `fsync` the directory.
- **Corrupt or empty JSON** fails closed. A claim fails with "The lock file <path> cannot be read. Use the operator force-unlock command". Reapers treat the key as held.
- **Temporary files:** at boot, reconciliation deletes each `*.json.tmp-*` file whose writer PID is not alive.

**One daemon on each machine.** The daemon holds an exclusive `flock` on `~/.codecast/daemon.lock` for its whole life. A second daemon that cannot take it exits with "Another daemon is running (pid <pid>)".

**The git mark.** When the directory exists and the phase is `held`, the daemon runs `git worktree lock --reason "codecast <conversationId> pid <pid>"`. The mark is derived from the lock file. It makes `git worktree remove`, `git worktree prune` and `releaseTree` (`apps/cli/src/worktreeGc.ts`) refuse the tree. Every lock delete runs `git worktree unlock` first.

### A.3 States of a key

| State             | Lock file                              | Directory          | Meaning                                                                                  |
| ----------------- | -------------------------------------- | ------------------ | ---------------------------------------------------------------------------------------- |
| `free`            | none                                   | absent or present  | No conversation holds the key.                                                           |
| `creating`        | `phase: creating`, epochs {e}, no PID  | being created      | The lock was written before `git worktree add` or `acquireWorkspace`.                    |
| `held`            | `phase: held`, epochs S (not empty)    | present            | Conversation c holds the key.                                                            |
| `missing_on_disk` | `phase: held`, epochs S                | absent             | The directory was removed while c held it.                                               |
| `retiring`        | `phase: retiring`, epochs {}           | present, then gone | `releaseSessionWorktree` is running.                                                     |
| `crash_surviving` | any phase, `bootId` of an earlier boot | any                | The daemon restarted and has not reconciled this key yet.                                |
| `foreign`         | `deviceId` of another device           | any                | Another machine holds the key through a shared filesystem. This daemon never changes it. |

Each epoch in S has a phase in memory. Only its presence in S, its PID and its start time are on disk.

| Phase         | Meaning                                                                              |
| ------------- | ------------------------------------------------------------------------------------ |
| `claimed`     | The epoch is in S. The provider has not started.                                     |
| `open`        | The provider process runs. Its PID and start time are in the lock.                   |
| `stopping`    | A stop attempt is in progress.                                                       |
| `unconfirmed` | A stop attempt ended and the process is still alive. A retry is due.                 |
| `stuck`       | Every retry failed. The session has a visible `session_error`. The epoch stays in S. |
| `done`        | The exit is confirmed, or the process never started. The epoch has left S.           |

**The release rule.** An epoch leaves S only when its exit is confirmed or it never started. The lock is deleted only when S is empty and the phase is not `retiring`. Every release names its key and its epoch: `release(key, c, e)`.

### A.4 Events

**Claims.** `claim(c, e)` comes from `start` or `reopen` of an owned profile.

| State                                                                       | Guard          | Next state               | Effect                                                                                                     |
| --------------------------------------------------------------------------- | -------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `free`, directory absent                                                    | —              | `creating`               | Create the lock. Then `git worktree prune` and `git worktree add` (or `acquireWorkspace`).                 |
| `free`, directory present                                                   | —              | `held`, e `claimed`      | Create the lock with `phase: held`. Run `git worktree lock`.                                               |
| `held` or `missing_on_disk` by c                                            | e > `maxEpoch` | unchanged state, S ∪ {e} | Update the lock: add e, set `maxEpoch = e`. A handoff keeps the old epoch until its own exit is confirmed. |
| `held`, `creating` or `missing_on_disk` by c                                | e ≤ `maxEpoch` | unchanged                | Refuse: "Epoch <e> of <c> is older than the epoch that holds worktree <name>".                             |
| `creating` by c                                                             | e > `maxEpoch` | unchanged                | Refuse, retryable: "Worktree <name> is being created". The work feed retries on its next update.           |
| `held`, `creating`, `missing_on_disk` or `retiring` by another conversation | —              | unchanged                | Refuse before any file change: "Worktree <name> is in use by session <holder>".                            |
| `retiring` by c                                                             | —              | unchanged                | Refuse, retryable: "Worktree <name> is being removed".                                                     |
| `crash_surviving`                                                           | —              | unchanged                | Refuse, retryable: "Worktree <name> is being reconciled".                                                  |
| `foreign`                                                                   | —              | unchanged                | Refuse: "Worktree <name> is in use on device <deviceId>".                                                  |
| lock unreadable                                                             | —              | unchanged                | Refuse (A.2).                                                                                              |

**Creation.**

| State                  | Event                 | Next state                                | Effect                                                                                                               |
| ---------------------- | --------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `creating`             | `create_done`         | `held`, e `claimed`                       | Update the lock to `phase: held`. Run `git worktree lock`.                                                           |
| `creating`             | `create_failed(c, e)` | `free` if S = {e}; else `missing_on_disk` | `release(key, c, e)`. Delete the partial directory if git left one. Return the creation error.                       |
| `missing_on_disk` by c | `claim(c, e)`, e new  | `creating`                                | Update the lock: add e, `phase: creating`. Run `git worktree unlock`, `git worktree prune`, then `git worktree add`. |

**Moves into `missing_on_disk`.** The daemon checks that the directory exists at each claim, at reconciliation, and at each `process_gone` check. If a `held` key has no directory, its state is `missing_on_disk`. The lock does not change. Processes of c may still run in the deleted directory, so the other rules still apply.

**Open and stop.**

| State                            | Event                                                                      | Guard                                | Next state      | Effect                                                                                                        |
| -------------------------------- | -------------------------------------------------------------------------- | ------------------------------------ | --------------- | ------------------------------------------------------------------------------------------------------------- |
| e `claimed`                      | `open_ok(pid)`                                                             | —                                    | e `open`        | Write `pid` and `pidStart` into the lock.                                                                     |
| e `claimed`                      | `open_failed`                                                              | —                                    | e `done`        | `release(key, c, e)`. Other epochs are not touched.                                                           |
| e `open`                         | `stop`: close, handoff stop, `closeUnclaimed`, `retain`, move source, kill | —                                    | e `stopping`    | Attempt 1: `session.close()`, then a fresh SIGKILL to the process group.                                      |
| e `stopping`                     | `exit_confirmed`                                                           | the process is not alive (A.2)       | e `done`        | `release(key, c, e)`. Release the lease of the epoch.                                                         |
| e `stopping`                     | `exit_unconfirmed`                                                         | alive after the wait of this attempt | e `unconfirmed` | Keep the epoch, the lease and the lock.                                                                       |
| e `unconfirmed`                  | `retry_due`                                                                | attempts < 3                         | e `stopping`    | A fresh `kill(-pgid, SIGKILL)`. No close: the provider close ran in attempt 1.                                |
| e `unconfirmed`                  | `retry_due`                                                                | attempts = 3                         | e `stuck`       | Write `session_error`: "The <agent> process <pid> did not exit. Worktree <name> stays locked." Keep the lock. |
| e `open`, `unconfirmed`, `stuck` | `process_gone`                                                             | the process is not alive             | e `done`        | `release(key, c, e)`. Clear the `session_error` that `stuck` wrote.                                           |

The waits after attempts 1, 2 and 3 are 1 s, 5 s and 30 s on the monotonic clock. A `stuck` epoch keeps a check every 30 s. Each key runs its ladder in its own task, so a slow key never delays the boot or other keys.

**Memoized closes.** Today `closeProvider` in `packages/provider-adapter/src/provider-session.ts` is `Effect.cached`, the facade's `close` in `packages/provider-adapter/src/facade.ts` keeps the first promise, and `stopGroup` in `packages/provider-adapter/src/provider-process.ts` keeps its first result even when the kill failed. A retry therefore sends no new kill. The build pass changes all three:

- `closeProvider` and the facade `close` keep only a `closed` outcome. A `failed` outcome clears the memo, so the next call runs again.
- `stopGroup` keeps only a confirmed exit. Each call that does not find the group gone sends `kill(-pgid, SIGKILL)` again.
- The ladder calls the provider's `terminate` (a fresh `stopGroup`) for attempts 2 and 3. It calls `processGone()` to confirm each attempt. Owned Claude gets `processGone` and `getProcessId` with the same meaning as `packages/provider-adapter/src/app-server-session.ts`.

**Teardown, move and stop.**

| State                              | Event                                                         | Next state                                         | Effect                                                                                                                                                                            |
| ---------------------------------- | ------------------------------------------------------------- | -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `held` by c                        | `kill(c, retireWorkspace = true)`                             | epochs `stopping`, then `retiring` when S = {}     | `releaseSessionWorktree` runs only after S is empty. A `stuck` epoch makes teardown return its error, and the directory stays.                                                    |
| `held` by c                        | `kill(c, retireWorkspace = false)`                            | epochs `stopping`, then `free`                     | The lock is deleted when S is empty. The directory stays.                                                                                                                         |
| `free`, or `held` by c with S = {} | `retire(c)`                                                   | `retiring`                                         | Write `phase: retiring`, holder c.                                                                                                                                                |
| `retiring`                         | `retire_done(removed)`                                        | `free`                                             | Delete the lock after the directory is gone.                                                                                                                                      |
| `retiring`                         | `retire_done(kept)` (a dirty worktree)                        | `free`                                             | Run `git worktree unlock` and delete the lock. The directory stays.                                                                                                               |
| `held` by c, e `open`              | `move_source_stop(c, e)`                                      | e `stopping`, then `done`                          | The source keeps the directory. The lock goes when S is empty. The destination claims its own key on its own machine.                                                             |
| `held` by c, e `open`              | `move_abort(c, e)` before the source stop                     | unchanged                                          | The source keeps running and keeps the lock.                                                                                                                                      |
| `held` by c, e `done`              | `move_stale`: the move is superseded after the source stopped | unchanged (`free` once S = {})                     | Nothing reopens epoch e. A new epoch on the source machine claims normally.                                                                                                       |
| any                                | `stopLocalSessionBackends`                                    | unchanged                                          | Stops tmux and app-server backends only. It never reads or changes an owned lock.                                                                                                 |
| any                                | `killConversationBackendsForAgentSwitch`                      | unchanged                                          | Stops legacy backends only. Its fallback `killConversationBackends(…, retireWorkspace = false)` stops owned epochs through the ladder above.                                      |
| any held state                     | `daemon_stop`                                                 | each open epoch `stopping`; the lock stays on disk | `closeAll` runs the first attempt of each ladder. A confirmed exit releases its epoch. Every other epoch stays in the lock for the next boot.                                     |
| any held state                     | `daemon_crash`                                                | `crash_surviving`                                  | Memory is lost. The lock and the detached provider process (`detached: true` in `packages/provider-adapter/src/provider-process.ts`) survive.                                     |
| any                                | operator force-unlock of <name> (a command the build adds)    | `free`                                             | Print the holder and each recorded PID with its liveness. Then run `git worktree unlock` and delete the lock. It kills nothing. Without `--force`, it prints and changes nothing. |

### A.5 Reapers that do not own the worktree

Every path that removes, prunes or sweeps a worktree calls `worktreeHeld(path)` first. A held, unreadable or foreign key is never removed.

| Site                                                                                | Operation                       | Today                                                | Change                                                                           |
| ----------------------------------------------------------------------------------- | ------------------------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------- |
| `apps/cli/src/daemon.ts:10310` `createWorktree`                                     | create for `start_session`      | No occupancy check. Default name `session-<random>`. | Claim through the lock. The default name includes the conversation id.           |
| `apps/cli/src/worktreeLegacy.ts:127` `createWorktreeLegacy`                         | create                          | Reuses an existing directory.                        | Callers claim first.                                                             |
| `apps/cli/src/workspace/lifecycle.ts:97` `acquireWorkspace`                         | create                          | No check.                                            | Claim when a conversation asks. `cast ws acquire` claims with the CLI as holder. |
| `apps/cli/src/workspace/lifecycle.ts:517` `releaseWorkspace`                        | remove                          | A per-name operation lock.                           | Refuse held keys.                                                                |
| `apps/cli/src/workspace/backends/local.ts`                                          | acquire and release             | Wraps the two functions above.                       | Covered by them.                                                                 |
| `apps/cli/src/workspace/cli.ts` `cast ws destroy`                                   | remove                          | Through `releaseWorkspace`.                          | Print the holder.                                                                |
| `apps/cli/src/worktreeGc.ts:311` `releaseSessionWorktree`                           | remove                          | String match on the path.                            | Runs only for a key in `retiring` held by the caller.                            |
| `apps/cli/src/worktreeGc.ts:416` `releaseTree`                                      | remove                          | Reads the git `locked` file.                         | Also refuse held keys.                                                           |
| `apps/cli/src/worktreeGc.ts:527` `releaseSessionMadeWorktrees`                      | remove                          | `realpath` for its own cwd only.                     | Refuse held keys.                                                                |
| `apps/cli/src/daemon.ts:26790` `reapOneTerminal`                                    | remove                          | Path from the tmux pane cwd.                         | Through `releaseTree`.                                                           |
| `apps/cli/src/daemon.ts:35742` → `apps/cli/src/hostDiskSweep.ts:132`, `:107`        | sweep, `rmSync` of move clones  | String prefix match.                                 | Refuse held keys.                                                                |
| `apps/cli/src/land/prune.ts:146` `pruneTree`                                        | remove                          | Reads git `locked`.                                  | Refuse held keys.                                                                |
| `apps/cli/src/workflow/runWorktree.ts`                                              | prune, create, remove           | Checks process cwds.                                 | Refuse held keys.                                                                |
| `apps/cli/src/workflow/mergeScratch.ts`, `apps/cli/src/lineTrialBranch.ts`          | create, remove                  | No check.                                            | Refuse held keys.                                                                |
| `apps/cli/src/workspace/pool/manager.ts`                                            | `worktree remove --force`, `rm` | The `rm` ignores git locks.                          | Refuse held keys before both.                                                    |
| `packages/session-process/src/teardown.ts` `killConversationBackends`               | remove                          | Removes when no error was caught.                    | Waits for every epoch to be `done`. A `stuck` epoch is an error.                 |
| `packages/session-process/src/teardown.ts` `killConversationBackendsForAgentSwitch` | legacy stop, then fallback kill | Does not touch owned runtimes.                       | No change. The fallback follows the row above.                                   |

### A.6 Reconciliation at boot

Before the daemon accepts a claim, it lists the lock files under the git common directory of each known project root and each root in its journal. For each lock, in its own task:

1. If `deviceId` is not this device, skip it. The key is `foreign`.
2. If the JSON cannot be read, leave it. The key stays held until an operator unlocks it.
3. If `osBootId` differs from the current boot id, every recorded process is dead: remove every epoch.
4. Otherwise, for each epoch: if the process is alive, start the stop ladder from attempt 2 (fresh SIGKILL). The daemon reaps and never adopts, because the pipes of the old process are gone. If it is not alive, remove the epoch.
5. `creating` with no live epoch: delete the partial directory, then the lock.
6. `retiring`: run `releaseSessionWorktree` again, then delete the lock.
7. Write the new `bootId` (the only write that changes `bootId`).

The server reopens each conversation at a new epoch through the normal work feed.

### A.7 Writers of occupancy and cwd today

| Site                                                                                             | Today                                                   | Change                                                         |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------- | -------------------------------------------------------------- |
| `apps/cli/src/execution/owned-worktree.ts:17` `activeWorktreeOwners`                             | In memory. Value: the conversation id.                  | Delete. The lock file replaces it.                             |
| `apps/cli/src/execution/owned-worktree.ts:40` `releaseOwnedWorktreeOccupancy`                    | Deletes every key of the conversation.                  | `release(key, c, e)`.                                          |
| `apps/cli/src/execution/owned-worktree.ts:46` `claimWorktreeOccupancy`                           | No epoch.                                               | Claim rules of A.4.                                            |
| `apps/cli/src/execution/owned-worktree.ts:120` creation failure                                  | Releases every key of the conversation.                 | `create_failed` of A.4.                                        |
| `apps/cli/src/execution/codex-pilot-settings.ts:191`, `:238`                                     | Codex `start` and `reopen` claim.                       | Claim `(c, e)`.                                                |
| `apps/cli/src/execution/claude-owned-profile.ts:312`                                             | Claude `reopen` claims and can throw after the claim.   | Claim `(c, e)`. A later throw is `open_failed`.                |
| `apps/cli/src/execution/codex-pilot-settings.ts:508` `ownedConversationCwds`                     | Keyed by conversation. Last writer wins.                | Delete. Read the cwd from the lock of `(c, e)`.                |
| `apps/cli/src/execution/codex-pilot-settings.ts:527` `forgetOwnedConversationCwd`                | Releases without waiting for the stop.                  | Delete.                                                        |
| `apps/cli/src/execution/codex-owned-pilot.ts:189` `forgetConversation`                           | Forgets the cwd without closing the pilot.              | Runs only after every epoch of c is `done`.                    |
| `apps/cli/src/execution/codex-owned-pilot.ts:415`, `:511`                                        | Record the cwd.                                         | `open_ok`: write the PID.                                      |
| `apps/cli/src/execution/codex-pilot-cleanup.ts:390` `closeOwnedPilotSession`                     | Releases occupancy even when `stopped` is false.        | `exit_confirmed` releases. Otherwise the ladder continues.     |
| `apps/cli/src/execution/codex-owned-children.ts` `retain`, `closeConversation`, `closeUnclaimed` | Each close releases every key of the conversation.      | Each close names its epoch.                                    |
| `apps/cli/src/execution/runtime-rail.ts:215` `forgetConversation`                                | Releases before it awaits the close.                    | Await every epoch's ladder first. A `stuck` epoch is an error. |
| `apps/cli/src/execution/runtime-rail.ts:392`                                                     | Forgets the conversation while a child can be live.     | Stop the child first.                                          |
| `apps/cli/src/execution/runtime-rail.ts:505` failed handoff → `closeUnclaimed(successor)`        | Releases the current epoch's claim too.                 | Releases the successor epoch only.                             |
| `apps/cli/src/execution/fenced-handoff.ts` `driver.stop(current)`                                | Releases the successor's claim.                         | Releases the current epoch only.                               |
| `packages/provider-adapter/src/provider-session.ts`, `facade.ts`, `provider-process.ts`          | Close and kill results are memoized, failures included. | See "Memoized closes".                                         |
| `packages/provider-adapter/src/claude-sdk-session.ts:459` owned Claude session                   | No `processGone` and no PID.                            | Expose both.                                                   |

---

## Part B. The version gate, the boot protocol and the launch policy

### B.1 The gate of each agent

`OwnedProfileSet` (`apps/cli/src/execution/driver.ts`) keeps one record for each agent (`claude`, `codex`). The shared `checking`, `complete`, `retryAfter` and `retryDelayMs` go away.

| Field        | Meaning                                                                                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------ |
| `state`      | `unknown`, `probing(stamp)`, `supported(v, stamp)`, `unsupported(reason, v, stamp)`, `failed(reason, stamp)` |
| `checking`   | The probe promise of this agent, or none.                                                                    |
| `abort`      | The `AbortController` of the probe. `daemon_stop` aborts it.                                                 |
| `timer`      | The retry timer of this agent, or none.                                                                      |
| `settledAt`  | Monotonic time of the last settle.                                                                           |
| `delay`      | 5 s at first. Doubles at each failure. At most 60 s. A success or `unsupported` resets it.                   |
| `retryAfter` | `settledAt + delay`, on the monotonic clock.                                                                 |

**The stamp** is `(mtime, inode)` of the binary that the launch runs, after `realpath`:

- **Claude:** the binary argument after the `disclaimArgv()` prefix, which is `launchBinary("claude")`. On macOS that is the clone `~/.codecast/bin/claude` from `stableClaudeBinary` (`apps/cli/src/stableClaudeBinary.ts`). Before it stamps, the gate calls `stableClaudeBinary()` so that the clone follows its source, then stamps the clone. Elsewhere it stamps the `realpath` of `claude` found on `agentSpawnPath()`.
- **Codex:** the `realpath` of `codex` found on `agentSpawnPath()`.
- If the file is not there, the stamp is `missing`.

### B.2 Gate events

| State                                | Event                            | Guard                        | Next state                                   | Effect                                                                                                                             |
| ------------------------------------ | -------------------------------- | ---------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `unknown`                            | `probe_due`                      | not stopped, no `checking`   | `probing(stamp)`                             | Stamp the binary. Run `runVersion` with this agent's abort signal.                                                                 |
| `failed`                             | `probe_due` (its timer)          | `now() >= retryAfter`        | `probing(stamp)`                             | The same.                                                                                                                          |
| `probing(s)`                         | `settle_supported(v)`            | the stamp now equals s       | `supported(v, s)`                            | Reset `delay`. Mark the registration dirty.                                                                                        |
| `probing(s)`                         | `settle_unsupported(r, v)`       | the stamp now equals s       | `unsupported(r, v, s)`                       | Too old, too new, or output that cannot be parsed. Reset `delay`. Mark dirty.                                                      |
| `probing(s)`                         | `settle_failed(r)`               | the stamp now equals s       | `failed(r, s)`                               | Missing binary or non-zero exit. `settledAt = now()`, `retryAfter = settledAt + delay`, double `delay`. Arm the timer. Mark dirty. |
| `probing(s)`                         | `probe_timeout`                  | 10 s on the monotonic clock  | `failed(timeout, s)`                         | Kill the probe's process group, then as `settle_failed`.                                                                           |
| `probing(s)`                         | any settle                       | the stamp now differs from s | `unknown`                                    | `binary_changed` while probing: discard the result, keep `delay`, run `probe_due` at once.                                         |
| `probing`                            | `load_failed` (`gated()` throws) | —                            | `failed(probe-error)` for each probing agent | Each agent gets its own `settledAt`, `retryAfter` and timer.                                                                       |
| `probing`                            | `daemon_stop`                    | —                            | `unknown`                                    | Abort the probe and kill its process group. A settle that arrives later changes nothing.                                           |
| `supported`, `unsupported`, `failed` | `binary_changed`                 | the stamp differs            | `unknown`                                    | Clear the timer and reset `delay`. Run `probe_due` at once.                                                                        |
| `supported(v, s)`                    | `launch`                         | the stamp at launch equals s | unchanged                                    | Start the provider.                                                                                                                |
| `supported(v, s)`                    | `launch`                         | the stamp differs            | `unknown`                                    | Fail the launch visibly. Re-probe. Live sessions continue (D10).                                                                   |
| `failed`                             | work feed update                 | `now() < retryAfter`         | unchanged                                    | None.                                                                                                                              |

The daemon reads the stamp at each probe, each launch and each work feed update.

**The parser** (`apps/cli/src/execution/owned-agent-version.ts`): no version token, or a token that is not semver, is `unsupported(unparseable)`. A non-zero exit is `failed(probe-error)`. ENOENT is `failed(missing)`.

### B.3 The boot protocol

**Server row.** `execution_daemon_boots` (`apps/server/convex/schema/session-delivery.tables.ts`) gets `boot_number`, `registration_seq` and `agent_statuses: [{ agent, status, message? }]`, with `status` one of `probing`, `owned`, `unsupported`, `failed`. `agent_statuses` replaces `owned_agents` and `unsupported_agents`. `ownedAgentsOf(row)` derives the owned list for every reader.

**`startExecutionDaemonBoot(ownerDeviceId, daemonBootId)`**, a new mutation:

- If the row's `daemon_boot_id` is `daemonBootId`, return its `boot_number`. Nothing changes.
- Otherwise set `boot_number` to the stored number plus 1 (1 when there is no row), set `daemon_boot_id`, set `registration_seq = 0`, and set every agent to `probing`. Return the new number. The older boot is now stale.

**`registerExecutionDaemonBoot`** takes `boot_number`, `registration_seq` and `agent_statuses`:

| Compared with the row                                   | Result                                                              |
| ------------------------------------------------------- | ------------------------------------------------------------------- |
| `boot_number` is lower                                  | Refuse with `stale_boot`. Change nothing.                           |
| the same boot, `registration_seq` ≤ the stored sequence | Return `superseded`. Change nothing.                                |
| the same boot, a higher `registration_seq`              | Store the statuses and the sequence. Run `flagUnownedBootSessions`. |

**Daemon side.**

| State          | Event                                       | Next state         | Effect                                                                                           |
| -------------- | ------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------ |
| starting       | `startExecutionDaemonBoot` returns b        | `boot_dirty`       | Statuses: `probing` for each agent. Send registration n = 1 at once, before any probe.           |
| starting       | `startExecutionDaemonBoot` fails            | starting           | Retry with backoff (1 s, doubling, at most 60 s). No probe and no launch run before it succeeds. |
| any            | a gate settles to a new status              | `boot_dirty`       | —                                                                                                |
| `boot_dirty`   | `register`                                  | `in_flight(n)`     | Send `(b, n)` with the current statuses. n increases with each send.                             |
| `in_flight(n)` | a gate settles                              | `in_flight(n + 1)` | Send `(b, n + 1)` at once. The older reply is then only a late reply.                            |
| `in_flight(n)` | `accepted(n)` for the latest n              | `clean(n)`         | Refresh the work feed subscription.                                                              |
| `in_flight(n)` | `accepted(m)` or `superseded(m)` with m < n | `in_flight(n)`     | A late reply. Wait for n.                                                                        |
| `in_flight(n)` | a network or server error for n             | `boot_dirty`       | Retry with backoff on the monotonic clock. Launches use the last accepted statuses until then.   |
| any            | `stale_boot`                                | stopped            | A newer daemon owns the device. Stop the owned runtime. Do not retry.                            |
| any            | `daemon_stop`                               | stopped            | Send nothing more.                                                                               |

`start` of `DaemonExecutionRuntime` (`apps/cli/src/execution/runtime-rail.ts`) no longer fails when a registration fails. `keepStartingFencedRuntime` (`apps/cli/src/execution/drivers/start-fenced-runtime.ts`) retries only `startExecutionDaemonBoot`.

**Launches never enroll against a stale row.** The server enrolls only when the row's `boot_number` is the device's latest and the agent's status is `owned`. The daemon checks its gate again at the start claim (`launch` in B.2). On a mismatch it fails the start visibly and marks the registration dirty.

### B.4 Live sessions across a status change (D10)

| Site                                                                                                              | Today                                                                                                | Change                                                                                                                                          |
| ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/server/convex/lib/execution-work.feed.ts`, steer-baton filter                                               | Drops every binding whose agent is not owned, ready ones included. The daemon then closes the child. | Keep a binding when `state` is `ready` and its `daemon_boot_id` is the row's boot. Apply the owned filter to fresh and successor bindings only. |
| `apps/server/convex/lib/unowned-boot.state.ts` `flagUnownedBootSessions`                                          | Flags every fenced session on the device, whatever its boot.                                         | Skip bindings that are `ready` on the current boot. A `probing` status flags nothing. A `failed` status says the check is retrying.             |
| `apps/server/convex/owned-claude-enrollment.test.ts`, "a boot registration that changes nothing reads no session" | Expects the error on a ready session after the agent leaves the owned list.                          | The build pass changes the expectation: no error for a ready session on the current boot.                                                       |

### B.5 The launch policy (D11)

One server function, `launchTarget(device, agent, row, now)`, decides every launch:

| Device                                            | Agent     | Row status for the agent | Result                                                             |
| ------------------------------------------------- | --------- | ------------------------ | ------------------------------------------------------------------ |
| remote, reserved, or wake-on-use cloud host       | any       | any                      | `legacy`: `enqueueStartSession`.                                   |
| any                                               | not owned | any                      | `legacy`.                                                          |
| local, offline (`last_seen` older than 2 minutes) | owned     | any                      | `fail`: "<machine> is offline".                                    |
| local, online                                     | owned     | no row                   | `fail`: "The daemon on <machine> has not reported its agents yet". |
| local, online                                     | owned     | `probing`                | `fail`: "Checking the <agent> version on <machine>".               |
| local, online                                     | owned     | `unsupported(m)`         | `fail`: "Owned launch failed: <m>".                                |
| local, online                                     | owned     | `failed(m)`              | `fail`: "Owned launch failed: <m>. The daemon retries the check."  |
| local, online                                     | owned     | `owned`                  | `owned`: enroll.                                                   |

`fail` sets `status: completed` and `session_error`, and writes no daemon command. Every caller that today reaches `enqueueStartSession` goes through `launchTarget`:

| Caller                                                                                                                                                             | Today                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------- |
| `apps/server/convex/lib/fenced-session-launch.state.ts` `enrollFreshOwnedRuntime`, `launchDispatchedSession`, `enrollLocalOwnedLaunch`, `enqueueFreshLocalSession` | `skipped` reaches `enqueueStartSession`. |
| `apps/server/convex/dispatch.ts` `createSession`, `switchProject`                                                                                                  | `switchProject` is always legacy.        |
| `apps/server/convex/taskSpawn.ts`, `apps/server/convex/subagentFleet.ts`, `apps/server/convex/conversationLifecycle.ts`, `apps/server/convex/users.ts`             | Legacy when skipped.                     |
| `apps/server/convex/sessionControl.ts` `reconfigureSession`, `switchSessionAgent`, `switchSessionProject`                                                          | Always legacy.                           |
| `apps/server/convex/castMachines.ts`, `apps/server/convex/handoff.ts`, `apps/server/convex/cloud.ts`                                                               | Always legacy.                           |

### B.6 Gate, protocol and boot-row sites today

| Site                                                                                                                                                               | Today                                                                            | Change                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `apps/cli/src/execution/driver.ts:251` `OwnedProfileSet`                                                                                                           | Shared backoff, `checking` and `complete`.                                       | B.1.                                                       |
| `apps/cli/src/execution/driver.ts:304` `checkVersions(now = Date.now())`                                                                                           | Wall clock, read before the probe.                                               | Monotonic clock, read at settle. No `now` parameter.       |
| `apps/cli/src/execution/owned-agent-version.ts:61` `runVersion`                                                                                                    | Internal abort only.                                                             | The agent's abort signal.                                  |
| `apps/cli/src/execution/owned-agent-version.ts:89` `classify`, `:136` the token                                                                                    | Non-zero exit → `failed/unreadable`; bad semver → `unsupported/version-too-old`. | B.2 parser.                                                |
| `apps/cli/src/execution/runtime-rail.ts:164` `start`, `:201` `stop`, `:260` `processWorkUpdate`                                                                    | One registration; `stop` waits for a probe; no re-registration.                  | B.3.                                                       |
| `apps/cli/src/execution/drivers/start-fenced-runtime.ts`                                                                                                           | Retries the whole `start`.                                                       | Retries `startExecutionDaemonBoot` only.                   |
| `apps/cli/src/execution/convexControlPlane.ts` `registerBoot`                                                                                                      | Sends `owned_agents` and `unsupported_agents`.                                   | Sends `boot_number`, `registration_seq`, `agent_statuses`. |
| `apps/server/convex/executionBindings.ts` `registerExecutionDaemonBoot`                                                                                            | No sequence.                                                                     | B.3. Add `startExecutionDaemonBoot`.                       |
| `apps/server/convex/lib/execution-daemon.state.ts` `registerExecutionDaemonBootInDb`, `registeredDaemonBoot`, `requireOwnedRuntimeBoot`, `claimExecutionStartInDb` | Patch without order; read `owned_agents`.                                        | B.3; read through `ownedAgentsOf`.                         |
| `apps/server/convex/edgeLink.ts` `admit`                                                                                                                           | Patches `edge_baton_hello` when the boot id matches.                             | No change.                                                 |
| `apps/server/convex/lib/edge/runLease.ts` `claimRunLease`                                                                                                          | Compares the boot id.                                                            | No change.                                                 |
| `apps/server/convex/lib/edge/device-move.state.ts`, `apps/server/convex/lib/edge/device-move-transition.state.ts`                                                  | Read the row and `owned_agents`.                                                 | Read through `ownedAgentsOf`.                              |
| `apps/server/convex/lib/execution-work.feed.ts`                                                                                                                    | B.4.                                                                             | B.4.                                                       |
| `apps/server/convex/lib/fenced-session-launch.state.ts`                                                                                                            | B.5.                                                                             | B.5.                                                       |

---

## Part C. The account environment

### C.1 The two functions

**`scrubProviderEnv(baseEnv)`** returns a copy of `baseEnv` with these keys deleted (`delete`, never set to `undefined`):

- every name and prefix in C.2;
- the session markers: `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_CHILD_SESSION`, `CLAUDE_CODE_SESSION_ID`, `CODECAST_SDK_SESSION`, `CODECAST_CLAUDE_BACKEND`, `MCP_TOOL_TIMEOUT`, and every name in `AGENT_SCRUBBED_ENV_VARS` and `AGENT_LAUNCH_UNSET_ENV` (`apps/cli/src/agentEnv.ts`).

It keeps `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY` (both cases), `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR` and `REQUESTS_CA_BUNDLE`. It keeps `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `LANG`, `LC_*` and every `XDG_*` unchanged: the daemon runs as the person, and an account is never selected through `HOME` or `XDG_*`.

**`ownedProviderEnv(agent, account, extraEnv)`**:

1. `scrubProviderEnv(process.env)`.
2. `PATH = agentSpawnPath()` (`apps/cli/src/agentSpawnPath.ts`). The build pass makes `agentSpawnPath` put the login-shell PATH from `~/.codecast/login-path` (`apps/cli/src/loginShellPath.ts`) first, so a daemon started by launchd finds the same binaries as the person's shell.
3. The account spec (C.3).
4. `extraEnv`: the stable-context variables (`CODECAST_STABLE_MODE`, `CODECAST_STABLE_GLOBAL`, `CODECAST_STABLE_EXCLUDE`, `CODECAST_CONVERSATION_ID`, names from `packages/snippets/src/stableContext.ts`), the runtime variables (`CLAUDE_CODE_ENTRYPOINT=sdk-ts`, `CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1`), and test overrides (`FAKE_CLAUDE_*`). `extraEnv` must not name a key from C.2: the builder throws.

Users:

| Function           | Called by                                                                                                                                                                                                                  |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ownedProviderEnv` | `openOwnedProvider` (`apps/cli/src/execution/codex-pilot-cleanup.ts`) for every owned start and reopen; `runVersion` with no account; `fetchRateLimitsViaAppServer` (`apps/cli/src/codexUsage.ts`) with the Codex account. |
| `scrubProviderEnv` | `preflightAgents` (`apps/cli/src/agentPreflight.ts`) and `probeSecureStorageSupport` (`apps/cli/src/ccAccounts.ts`). They keep their own `searchPath`, `probeDir` and `opts.env`, applied after the scrub.                 |

`packages/provider-adapter/src/provider-process.ts` requires `env` and never reads `process.env`. `packages/provider-adapter/src/claude-sdk-session.ts` starts from the `env` it receives. On macOS owned Claude runs through `cast _disclaimed --`. `execDisclaimed` (`apps/cli/src/disclaim.ts`) passes on its own environment, which is the `env` the provider process received, so the builder's result reaches Claude.

### C.2 Variables that `scrubProviderEnv` deletes

| Group                   | Variables                                                                                                                                                                                                                                                                                                                                     |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AWS                     | every `AWS_*`                                                                                                                                                                                                                                                                                                                                 |
| Claude cloud backends   | every `ANTHROPIC_BEDROCK_*`, `ANTHROPIC_VERTEX_*`, `ANTHROPIC_FOUNDRY_*`, `CLAUDE_CODE_USE_*`; `CLAUDE_CODE_SKIP_BEDROCK_AUTH`, `CLAUDE_CODE_SKIP_VERTEX_AUTH`, `CLAUDE_CODE_SKIP_FOUNDRY_AUTH`                                                                                                                                               |
| Google                  | `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_CLOUD_PROJECT`, `CLOUD_ML_REGION`, `GOOGLE_VERTEX_LOCATION`                                                                                                                                                                                                                                         |
| Azure                   | every `AZURE_OPENAI_*`                                                                                                                                                                                                                                                                                                                        |
| Claude auth and routing | `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_CUSTOM_HEADERS`, `ANTHROPIC_BETAS`, `ANTHROPIC_UNIX_SOCKET`, `CLAUDE_CODE_API_KEY_HELPER_TTL_MS`, `CLAUDE_CODE_CLIENT_CERT`, `CLAUDE_CODE_CLIENT_KEY`, `CLAUDE_CONFIG_DIR`, `CLAUDE_SECURESTORAGE_CONFIG_DIR`, `CODECAST_CC_ACCOUNT` |
| Claude model routing    | `ANTHROPIC_MODEL`, `ANTHROPIC_SMALL_FAST_MODEL`, `ANTHROPIC_DEFAULT_OPUS_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL`, `ANTHROPIC_DEFAULT_HAIKU_MODEL`, `CLAUDE_CODE_SUBAGENT_MODEL`                                                                                                                                                              |
| Telemetry headers       | `OTEL_EXPORTER_OTLP_HEADERS`                                                                                                                                                                                                                                                                                                                  |
| OpenAI and Codex        | `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_API_BASE`, `OPENAI_ORG_ID`, `OPENAI_ORGANIZATION`, `OPENAI_PROJECT_ID`, `CODEX_API_KEY`, `CODEX_HOME`, `CODECAST_CODEX_HOME`                                                                                                                                                                     |

### C.3 The account spec

| Agent  | Pinned account                                                                                                                  | No pinned account (D1)                                                                                                |
| ------ | ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Claude | `launchAccountEnv` (`apps/cli/src/ccAccounts.ts`) gives `unset`, `files` and `env`. Apply `env`, then the exports of each file. | Resolve the active profile and call `launchAccountEnv` for it. The keychain login is a spec with no files and no env. |
| Codex  | `resolveCodexAccount` (`apps/cli/src/codexAccounts.ts`) gives the account home. Set `CODEX_HOME` to it.                         | Resolve the active Codex login to its home the same way.                                                              |

**Rules.**

- **Files:** an unreadable file, or a file with no `export` line, fails closed with a terminal `OwnedOpenError`.
- **Empty values:** `export KEY=` or `export KEY=''` for `CLAUDE_CODE_OAUTH_TOKEN` or `CLAUDE_SECURESTORAGE_CONFIG_DIR` fails closed. Any other empty value deletes the key.
- **Expired logins:** a Claude account with `login_expired_at`, or a dormant store past `refresh_expires_at`, fails the launch: "Claude account <name> needs a new sign-in". The keychain login fails when `credentialHealth` reports no usable refresh token. A Codex home with no `auth.json`, or an `auth.json` with neither tokens nor an API key, fails: "Codex account <name> needs a new sign-in".
- **`CLAUDE_CONFIG_DIR`** is always deleted and never set. The Claude credential store is selected by `CLAUDE_SECURESTORAGE_CONFIG_DIR` from the account file.

**Settings files.** Claude reads an `env` block and `apiKeyHelper` from `~/.claude/settings.json`, the project's `.claude/settings.json` and `.claude/settings.local.json`, and managed settings. Those values apply inside Claude after the process environment, so the builder cannot remove them. Before a launch the daemon reads these files. If an `env` block names a key from C.2, or if `apiKeyHelper`, `awsCredentialExport`, `awsAuthRefresh`, `forceLoginMethod` or `forceLoginOrgUUID` is set, the launch fails: "<file> sets <key>, which selects another account". The persistence key that `ensureClaudeSettingsPersistence` (`apps/cli/src/agentEnv.ts`) writes is allowed. Codex reads `config.toml` from `CODEX_HOME`, which is the account home. If it sets `model_provider` to a value other than `openai`, or defines a provider with `base_url` or `env_key`, the launch fails the same way.

### C.4 The Codex pin path

No field carries a Codex pin today. The build pass adds `codexAccount` (`codex_account` on the wire) next to `ccAccount` at each hop:

| Hop               | Site                                                                                                                                    |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Shared type       | `IsolationSpec` in `packages/agent-clients/src/executionBinding.ts`                                                                     |
| Server validators | `apps/server/convex/lib/execution-binding.validators.ts`: the target type, `storedIsolation`, `wireIsolation`, the mutation validator   |
| Schema            | `apps/server/convex/schema/session-delivery.tables.ts`: `successor_intent.isolation` and the binding isolation                          |
| Launch            | `apps/server/convex/lib/fenced-session-launch.state.ts`: take `launch.codex_account` when the person pinned one                         |
| Feed              | `apps/server/convex/lib/execution-work.feed.ts` through `executionRequestWire` in `apps/server/convex/lib/execution-binding.state.ts`   |
| Daemon parser     | `apps/cli/src/execution/work-feed-parser.ts`                                                                                            |
| Daemon to server  | `apps/cli/src/execution/convexControlPlane.ts` `targetWire`                                                                             |
| Consumer          | a Codex resolver beside `resolveOwnedClaudeEnv` in `apps/cli/src/execution/owned-launch-env.ts`, used by the Codex `start` and `reopen` |

The server passes a pin only when the person chose one. With no pin, the daemon resolves the active login (D1) for both agents. The server's auto-pick of the active Claude profile is removed, so both agents follow one rule.

### C.5 Census of environment sites, with a decision for each

| Site                                                                                                                                                                         | Launches                      | Path   | Strips today                      | Decision                                                |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | ------ | --------------------------------- | ------------------------------------------------------- |
| `apps/cli/src/execution/codex-pilot-cleanup.ts` `openOwnedProvider`                                                                                                          | owned Claude and Codex        | owned  | daemon scrub at load              | `ownedProviderEnv`.                                     |
| `packages/provider-adapter/src/provider-process.ts:119`                                                                                                                      | the provider child            | owned  | none; falls back to `process.env` | Require `env`.                                          |
| `packages/provider-adapter/src/claude-sdk-session.ts:96`                                                                                                                     | owned Claude                  | owned  | three markers                     | Start from the `env` it receives.                       |
| `apps/cli/src/execution/codex-owned-pilot.ts:410`, `apps/cli/src/execution/claude-owned-profile.ts:332`                                                                      | owned start and reopen        | owned  | none or the `unset` list          | Pass the account spec.                                  |
| `apps/cli/src/execution/owned-launch-env.ts`                                                                                                                                 | account overlay               | owned  | the `unset` list                  | Becomes C.3.                                            |
| `apps/cli/src/execution/owned-agent-version.ts:66` `runVersion`                                                                                                              | version probe                 | owned  | daemon scrub                      | `ownedProviderEnv` with no account.                     |
| `apps/cli/src/agentPreflight.ts:208`                                                                                                                                         | version and smoke checks      | probe  | short drop list                   | `scrubProviderEnv`.                                     |
| `apps/cli/src/ccAccounts.ts` `probeSecureStorageSupport`; caller `apps/cli/src/daemon.ts:6912`                                                                               | `claude auth status`          | probe  | none                              | `scrubProviderEnv`.                                     |
| `apps/cli/src/codexUsage.ts:303`                                                                                                                                             | `codex app-server` rate probe | probe  | none; sets `CODEX_HOME`           | `ownedProviderEnv` with the account.                    |
| `apps/cli/src/disclaim.ts` `execDisclaimed`                                                                                                                                  | every macOS owned Claude      | owned  | passes its own environment on     | No change (C.1).                                        |
| `apps/cli/src/index.ts` `claude auth login`                                                                                                                                  | sign-in                       | person | none                              | Keep.                                                   |
| `apps/cli/src/daemon.ts:1279` `SAFE_ENV`, `apps/cli/src/daemon.ts:34719` and `:43208` respawn                                                                                | the daemon and tmux base      | root   | `scrubAgentEnv`                   | Keep. Owned paths do not depend on it.                  |
| `apps/cli/src/codex-app-server.ts:982`                                                                                                                                       | non-owned `codex app-server`  | legacy | daemon scrub                      | Removed with the legacy launchers (Q1).                 |
| `apps/cli/src/claudeSdk/client.ts:395`, `apps/cli/src/claudeSdk/options.ts`                                                                                                  | the old SDK host              | legacy | daemon scrub, markers             | Removed with the legacy launchers (Q1).                 |
| `apps/cli/src/claudeWrapper.ts:461`                                                                                                                                          | Claude in the tmux fallback   | legacy | none                              | Removed in this pull request (D2).                      |
| `apps/cli/src/daemon.ts:29677`, `:32495`; `apps/cli/src/daemon-commands/start-session.ts:640`; `apps/cli/src/daemon-commands/resume-fallback.ts:527`; `apps/cli/src/tmux.ts` | tmux                          | legacy | `env -u` of markers               | Removed with the legacy launchers (Q1).                 |
| `apps/cli/src/workspace/hooks.ts:106`, `apps/cli/src/workspace/setup.ts:71`                                                                                                  | the person's hooks and setup  | person | none                              | Keep. Scripts may need cloud credentials.               |
| `apps/cli/src/agentReviewsHost.ts:183`, `apps/cli/src/subscriptionCall.ts:97`, `apps/cli/src/lineTry.ts` and `apps/cli/src/lineReplay.ts` (prompt dry-run harness)           | review and graded calls       | other  | their own allowlists              | Keep.                                                   |
| `apps/cli/src/orgInitRun.ts`, `apps/cli/src/opencodeServer.ts`, cast re-runs                                                                                                 | cast commands, opencode       | other  | varies                            | Keep. They do not start owned Claude or Codex directly. |

---

## Part D. Coverage per cell

"Model" names the TLA+ action or rule. "Trace" names a row of Part F. "Build pass" is a test the build pass adds with the code.

| Cell                                                           | Model                                                                        | Trace                    |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------ |
| A contention in each held state                                | `Claim`, `NoDualConversation`                                                | P1 (passing), build pass |
| A claim while `retiring`                                       | `Claim`, `PinRetiring` mutation                                              | build pass               |
| A stale epoch (`maxEpoch`)                                     | `Claim` requires a newer epoch                                               | build pass               |
| A claim while `creating`                                       | `Claim` from `creating`                                                      | build pass               |
| A handoff whose current stop is unconfirmed                    | `OpenFail`, `EpochSet` mutation                                              | F1                       |
| A `create_failed`                                              | `CreateFail`                                                                 | F2                       |
| A git root that cannot be resolved                             | none                                                                         | F3                       |
| A unconfirmed stop, retries, `stuck`                           | `KillUnconfirmed`, `RetryKill`, `Escalate`, `UnconfirmedSettles`             | F4, F6                   |
| A lock on disk and its fields                                  | `PersistLock` mutation                                                       | F5a                      |
| A crash with a surviving process                               | `Crash`, `Boot`, `Reconcile`, `ReconcileOnBoot` mutation, `DeadLockReleased` | F5b                      |
| A zombie, `D` and `U` states, PID reuse, other OS boot         | none (a function of A.2)                                                     | build pass               |
| A foreign device, corrupt JSON, temp files, CAS, singleton     | none                                                                         | build pass               |
| A case-insensitive key                                         | none                                                                         | build pass               |
| A `process_gone`                                               | `ProcessExits`, `ObserveGone`                                                | build pass               |
| A kill with and without retire; retire `kept`                  | `BeginRetire`, `FinishRetire` (absent or present), `RetireWaits` mutation    | build pass               |
| A other reapers                                                | `Reap`, `ReapersRespectLock` mutation                                        | build pass               |
| A `missing_on_disk`, recreate with unlock and prune            | `UserDeletes`, then `Claim`                                                  | build pass               |
| A move, abort, stale move, `daemon_stop`, operator unlock      | `BeginStop`, `Crash`                                                         | build pass               |
| A memoized closes                                              | `RetryKill` needs a fresh kill                                               | build pass               |
| B backoff from settlement                                      | `BackoffFromSettlement`, `FromSettlement` mutation                           | F8a                      |
| B monotonic clock                                              | time in the model only moves forward                                         | F8b                      |
| B backoff for each agent, both agents failing                  | `PerAgentBackoff` mutation, `owned-version-gate-reach`                       | build pass               |
| B `daemon_stop` cancels the probe                              | `DaemonStop`, `StoppedQuiet`, `CancelOnStop` mutation                        | build pass               |
| B probe timeout and hang                                       | `ProbeTimesOut`, `ProbeSettles`, `HangSpec`, `Timeouts` mutation             | build pass               |
| B retry and recovery                                           | `FailedRecovers`, `RetryTimer` mutation                                      | build pass               |
| B `load_failed`                                                | `LoadFails`                                                                  | build pass               |
| B `binary_changed`, also while probing; launch stamp check     | `BinaryChanges`, `NoticeChange`, `Settle` discard, `BinaryCheck` mutation    | build pass               |
| B boot numbers, `stale_boot`, late replies                     | `StartBoot`, `Deliver`, `MonotonicSeq` mutation, `RowFromNewestBoot`         | F9, P2 (passing)         |
| B `registerBoot` failure, convergence                          | `Lose`, `RetryOnFailure` mutation, `ServerConverges`                         | build pass               |
| B live sessions across a status change (D10)                   | none                                                                         | build pass (B.4)         |
| B launch policy (D11)                                          | none                                                                         | F10, build pass          |
| C polluted environment, proxy kept, Codex account home         | none                                                                         | F7                       |
| C settings files, empty values, expired logins, Codex pin path | none                                                                         | build pass               |

## Part E. TLA+ models

Run `JAVA_HOME=/opt/homebrew/opt/openjdk bun tests/models/run-models.ts`. The runner checks temporal properties after the search ends (`-lncheck final`), so the results do not depend on the machine's speed. Every configuration is in `tests/models/expectations.json`.

**`OwnedWorktreeOccupancy`** (2 epochs, `MaxRetry = 2`, 2 boots). Invariants, checked with 2 conversations: `TypeOK`, `NoDualConversation`, `LockCoversLive`, `EpochCovered`, `NoRemoveWhileLive`. Properties, checked with 1 conversation under weak fairness: `UnconfirmedSettles`, `DeadLockReleased`. Both properties are about one conversation's own lock, and a second conversation can only be refused, so one conversation covers them. `FinishRetire` ends with the directory absent or kept. A claim requires an epoch newer than every epoch the conversation used.

| Configuration                                  | Guard removed                | Result                                                                                                          |
| ---------------------------------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `owned-worktree-occupancy`                     | none (invariants)            | holds, 51,826 states                                                                                            |
| `owned-worktree-occupancy-liveness`            | none (properties)            | holds, 1,372 states                                                                                             |
| `owned-worktree-occupancy-single-epoch`        | the lock holds one epoch     | `LockCoversLive`, then `NoDualConversation`: the successor fails to open and frees the lock while epoch 1 runs. |
| `owned-worktree-occupancy-memory-lock`         | the lock is in memory        | `LockCoversLive`, then `NoDualConversation` after a crash                                                       |
| `owned-worktree-occupancy-no-stop-retry`       | no retry, no escalation      | `UnconfirmedSettles`                                                                                            |
| `owned-worktree-occupancy-no-reconcile`        | no reconciliation            | `DeadLockReleased`                                                                                              |
| `owned-worktree-occupancy-unpinned-retire`     | claims allowed in `retiring` | `NoRemoveWhileLive`                                                                                             |
| `owned-worktree-occupancy-early-retire`        | retire while epochs are live | `NoRemoveWhileLive`                                                                                             |
| `owned-worktree-occupancy-reaper-ignores-lock` | reapers ignore the lock      | `NoRemoveWhileLive`                                                                                             |

**`OwnedVersionGate`** (2 agents that start with good binaries, time 0 to 3, delay 2, timeout 2, 1 transient failure for each agent, 1 binary change, which can reach `old` or `gone`). `MaxTime` is a horizon: at the horizon every timer has expired. Invariants: `TypeOK`, `RespectsBackoff`, `BackoffFromSettlement` (`retryAfter >= settledAt + delay`), `StoppedQuiet` (no probe runs after `daemon_stop`), `NoLaunchOnChangedBinary`. Properties: `ProbeSettles`, `FailedRecovers` (a failed agent with a good binary becomes `supported`). `FairSpec` gives the probe strong fairness. `HangSpec` lets a probe hang forever, so only the timeout settles it.

| Configuration                            | Guard removed                          | Result                                          |
| ---------------------------------------- | -------------------------------------- | ----------------------------------------------- |
| `owned-version-gate`                     | none                                   | holds, 16,654 states                            |
| `owned-version-gate-hang`                | none, under `HangSpec`                 | holds                                           |
| `owned-version-gate-reach`               | none; `NotBothFailed` is a reach check | violated: both agents fail together             |
| `owned-version-gate-backoff-from-start`  | backoff from the probe start           | `BackoffFromSettlement`, then `RespectsBackoff` |
| `owned-version-gate-shared-backoff`      | one backoff for all agents             | `BackoffFromSettlement`, then `RespectsBackoff` |
| `owned-version-gate-probe-outlives-stop` | `daemon_stop` does not cancel          | `StoppedQuiet`                                  |
| `owned-version-gate-no-timeout`          | no probe timeout, under `HangSpec`     | `ProbeSettles`                                  |
| `owned-version-gate-no-binary-check`     | no stamp check at launch               | `NoLaunchOnChangedBinary`                       |
| `owned-version-gate-no-retry-timer`      | a failed agent is never probed again   | `FailedRecovers`                                |

**`OwnedBootRegistration`** (2 daemons that may run at the same time, 1 lost message, messages delivered in any order). Each daemon's status changes once, from `probing` to `owned` or `failed`. `unsupported` orders the same way as `failed`, so the model leaves it out. `StartBoot` allocates the boot number. Each daemon registers `probing` first. The server refuses an older boot with `stale_boot`, which stops that daemon. Invariant: `RowFromNewestBoot` (once the newest boot has a registration accepted, the row belongs to it). Property: `ServerConverges` (eventually the row always equals the newest daemon's statuses).

| Configuration                         | Guard removed                           | Result              |
| ------------------------------------- | --------------------------------------- | ------------------- |
| `owned-boot-registration`             | none                                    | holds, 4,633 states |
| `owned-boot-registration-no-sequence` | the server accepts any order            | `RowFromNewestBoot` |
| `owned-boot-registration-no-retry`    | a lost registration counts as delivered | `ServerConverges`   |

**Time.** Every configuration of the three models finishes in under 4 seconds on a laptop, about 19 seconds for all 21. The full `run-models.ts` takes 98 seconds on a laptop, inside the CI job's 5 minute limit.

**Rules removed in round 3.** `NoStaleOpen`, `NoSettleAfterStop`, `NoRegression` and `NoStaleEnroll` tested a flag that only the removed guard could set. `StoppedQuiet` and `RowFromNewestBoot` replace two of them with checks of real state. The stale-epoch check is one comparison with `maxEpoch`, and the daemon's recheck at the start claim is one comparison of statuses. Tests cover both.

**What the models leave out:** the content of the lock file, process identity, the case-insensitive key, the waits, the launch policy, the settings files and the environment. Part D names the test for each.

## Part F. Fault-injection traces

CLI traces are in `apps/cli/src/execution/owned-launch-faults.test.ts`. Server traces are in `apps/server/convex/owned-launch-faults.test.ts`. Each `test.failing` was also run as a plain `test` to confirm that it fails for the reason in the last column.

| #   | Test                                                                                                 | Fault injected                                                                                                    | Observed today                                                                   |
| --- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| P1  | a second conversation is refused while the first holds the worktree (passing)                        | none                                                                                                              | Refused.                                                                         |
| F1  | epoch handoff: an unconfirmed stop of the current epoch keeps the worktree when the successor closes | Through `processWorkUpdate` and the real handoff. Epoch 1's close and dispose reject, so its stop is unconfirmed. | Epoch 1's process is still alive, yet another conversation claims the worktree.  |
| F2  | creation failure releases only the epoch that failed to create                                       | A second claim of the same conversation fails to create.                                                          | The first key is released. Another conversation claims it.                       |
| F3  | an unresolvable git root fails by name                                                               | The project path is not a git repository.                                                                         | The error is `fatal: not a git repository`.                                      |
| F4  | unconfirmed stop keeps the worktree held for the conversation                                        | `close` returns `failed`; `dispose` throws.                                                                       | The occupancy is released.                                                       |
| F5a | a held worktree has an on-disk lock that names its holder                                            | A claim.                                                                                                          | No lock file.                                                                    |
| F5b | daemon crash: a lock left by the previous boot with a live process refuses another conversation      | A lock file from an earlier boot names a live detached process. Memory is cleared.                                | Another conversation claims the worktree.                                        |
| F6  | owned Claude exposes processGone and its pid for stop confirmation                                   | Open the fake owned Claude.                                                                                       | Both are `undefined`.                                                            |
| F7  | a polluted daemon env never reaches the owned provider child                                         | 21 cloud, auth and routing variables in `process.env`; a Codex account home with `auth.json`; `HTTPS_PROXY`.      | The proxy and the account `CODEX_HOME` arrive, and so do all 20 other variables. |
| F8a | a slow failed probe measures its backoff from settlement                                             | The probe settles 10 s after it starts (both clocks).                                                             | A check 4,999 ms after settlement probes again.                                  |
| F8b | the retry backoff follows the monotonic clock when the wall clock moves back                         | The wall clock moves back one hour while 6 s pass on the monotonic clock.                                         | No retry.                                                                        |
| P2  | a newer boot's registration replaces the older boot (passing)                                        | none                                                                                                              | The row names the newer boot.                                                    |
| F9  | boot start allocates boot numbers and a late registration from an older boot is refused              | Start boot 1 and boot 2, register boot 2, then register boot 1 late.                                              | `startExecutionDaemonBoot` does not exist.                                       |
| F10 | a failed probe fails new launches visibly instead of starting tmux                                   | A boot that owns no agent.                                                                                        | One `start_session` command. No `session_error`.                                 |

The F1 trace needed one change to its fixture: `apps/cli/src/execution/codex-owned-pilot-fixture.ts` gives its sync service an `updateProjectPath` that does nothing, because an isolated start calls it.

## Open questions

| #   | Question                                                                                            | Recommended answer                                                                                                                                                    |
| --- | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1  | No open pull request removes the legacy tmux, old SDK and non-owned app-server launchers.           | Remove the tmux fallback spawn (`apps/cli/src/claudeWrapper.ts:461`) here (D2). Open one follow-up pull request for the rest. Until it merges, they keep their scrub. |
| Q2  | A person may use Bedrock or a gateway on purpose through `settings.json`. C.3 fails those launches. | Keep the failure. The message names the file and the key. A later change can add an explicit account type for gateways.                                               |
| Q3  | Pull request #397 changes the stop path of owned sessions.                                          | Check #397 before the build pass. If it changes `closeOwnedProvider` or `stopGroup`, build the ladder on top of it.                                                   |
