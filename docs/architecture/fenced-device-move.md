# Move a fenced conversation

## First change

Refuse device and runner transfers while `execution_protocol_state` has
a value. This includes legacy quiescence. Reject the request before it can change ownership, release the source,
claim a cloud checkout, or queue a resume.

Today a same-account move changes the conversation device and leaves
the execution epoch and ready row in place. The destination cannot claim
that row. The old lease can survive the move and work again after a move
back. An unstarted permit can stay at the queue head.
[Device writers](../../apps/server/convex/devices.ts) · [Run leases](../../apps/server/convex/lib/edge/runLease.ts)

On main, `claimExecutionStart`, `rejectHeadDelivery`,
`releaseClaimBeforeEffect`, and `abandonAmbiguousAndResend` do not compare
the caller's device with the conversation device. They check the current
execution row or the attempt fence. The first change leaves these
mutations to the fenced execution protocol.
[Execution authority](../../apps/server/convex/executionBindings.ts)

| Writer                                                                   | Behavior for a conversation under the execution protocol                                                                                                          |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `moveSessionToDevice`, `reparentSessionToDevice`, `reassignToDevice`     | Refuse with a reason before the ownership or command writes.                                                                                                      |
| `claimConversation`, `claimConversationForStart`, `setConversationOwner` | Refuse the legacy claim or set. The pre-start claim returns `won: false` and the reason.                                                                          |
| `claimDeviceAccount`                                                     | Scan bounded pages and move eligible legacy rows. Count each fenced row as skipped and report the refusal with the final count.                                   |
| `registerManagedSession`                                                 | Return `notOwner` and the reason for a different device. Other registrations can refresh the managed row and heartbeat. They do not write the conversation owner. |
| Cloud `placeConversation`, `claimSharedCheckout`, and `parkOnCloudHost`  | Refuse with a reason before placement, checkout, or spawn writes.                                                                                                 |
| `reconfigureSession`                                                     | Refuse a cloud request or a target device change, even without a pending park. Return `reconfigured: false` with a reason. Dispatch shows the reason to the user. |
| Transcript ingest                                                        | Skip the device backfill. Keep the other ingest updates.                                                                                                          |
| `mergeDuplicateUser`                                                     | Refuse the merge if the source owns an execution head. Check each runner row before the merge writes it. A dry run can still show the proposed changes.           |

A single session with a large linked pending-message queue can still exceed
one transaction. Tests of the current transfer reached this limit at about
16,000 small messages or 850 messages of 10 KB each.

The legacy start and pending-message guards already refuse fenced work.
`moveToRemote` queues no transfer for a fenced session: it records a normal
move instead (see below). It refuses a session in legacy quiescence before it
queues a transfer. Migration plans skip
fenced rows with a reason. If a session becomes fenced before the transfer
starts, mark the migration row failed.

`runHere` records a normal move for a fenced session that its owner moves.
`enqueueQuiesce` refuses fenced sessions. `failSession`
clears the migration marker and skips the restore command for those sessions. Migration completion uses
the same device move check.

Conversation creation sets the owner on a new row. Only execution
initialization, legacy quiescence, and successor activation set
ownership in the fenced protocol.
[Ingest and un-park](../../apps/server/convex/conversations.ts) · [Registration](../../apps/server/convex/managedSessions.ts) · [Cloud placement](../../apps/server/convex/cloudPlacement.ts) · [Account merge](../../apps/server/convex/admin_mergeUser.ts) · [Migrations](../../apps/server/convex/sessionMigrations.ts)

## Later epoch move

Ship these changes in order. Keep the refusal in the move entry points
until the first two steps pass together.

1. **Record and fences.** Store the source epoch, source lease, attempt,
   destination device and runner, and next epoch. Block source work and
   blob reads at once. Apply the fence to lease claim and renew, permit
   claim and start, event append, and the execution mutations above.
   Clear an unstarted claim and preserve its delivery ID and sequence.

   Let the source settle only its exact started attempt. End the window
   at the earlier of its deadline and the lease's `expires_at`.
   Do not renew the old lease. On expiry, mark the
   attempt ambiguous. Require evidence before delivery continues.

   The internal `edgeRunLease.recordMove` mutation stores the record on the
   execution head. It preserves the current owner and admission epoch.
   The same transaction clears an unstarted claim. It schedules expiry for a
   started attempt with a live lease. If there is no live lease, it marks
   the attempt ambiguous in that transaction.

   Only a started slot opens a settlement window. The source must present
   the recorded lease token while both the attempt and slot are started.
   Releasing the lease closes the window. An ambiguous slot stays held for
   evidence review during successor preparation. While the recorded lease
   and window are live, an identical outcome can return a duplicate receipt
   without changing the slot.

   The recorded lease determines the deadline. The window ends when that lease expires or 30 seconds
   after the move is recorded, whichever is earlier. An authenticated
   source stop or replacement boot closes it immediately. A missing,
   expired, or released lease gives no window. A forced move closes the
   window at once.

2. **Prepare and activate.** Authorize successor creation from the move
   record and the destination credentials. The source lease token stays
   with the source. Set `owner_user_id` on the destination's `execution_bindings` row.
   Use the destination runner. Authorize `publishReadyBinding`,
   `publishStartFailedBeforeEffect`, `publishStartAmbiguous`, and
   `disposePreReadyBinding` against that row and move record.

   The server can stage the successor and its queue before the source stops.
   It holds destination startup and activation until an authenticated source
   stop releases the exact recorded lease, or the source device confirms a
   newly registered boot. An ordinary release or lease expiry keeps the move
   on hold.

   Set `admission_epoch` to the successor for new messages during the move.
   Retarget the old `pending` rows in indexed batches of at most 100.
   Keep message IDs and sequence numbers. Pause admissions on abort.
   Retarget staged rows to the source before the server restores its
   admission epoch. Require a new source lease after an abort. Abort can
   resume a source binding that has no confirmed stop, once the destination
   has no live or uncertain runtime. A confirmed source stop requires a
   separate recovery path before the source can run again.

   Activate only after the destination is ready and the old attempt has
   a terminal outcome. Transfer the head owner, conversation `user_id`,
   undelivered messages, triggers, and event-run owner together. Preserve
   `author_user_id` or set it to the former runner if it is empty.
   Queue `resume_session` and any continue message only after activation.
   An ambiguous attempt blocks both.

3. **Enable move entry points.** Use the same transition for a move, a
   reparent, and a move back. Test that no old token works after a move back.
   Also test a live or offline source, expiry, abort, partial retarget,
   cross-account readiness and cleanup, and a claim before or after start.
   Test each legacy writer with and without the execution protocol.

Before you enable moves, define how to recover a stopped source if the
destination fails after preparation or after a partial retarget.

## Force a move when the source is unavailable

The account that currently runs the session can explicitly authorize a forced move after acknowledging
that the source may still be running. The server records who authorized it
and when.
The destination still needs its registered boot, exact ready binding, and
the completed queue retarget. A normal move still needs source stop or
replacement boot proof.

A forced move closes the source settlement window immediately. A started
or ambiguous delivery stays in doubt. At activation the same attempt and
message move to the destination epoch, with the same IDs and sequence.
The attempt keeps its source epoch for reference. The destination needs
evidence to settle it and cannot start it again.

Activation releases the old lease and records the force authorization on
the quarantined source binding. The old epoch cannot become current again.
The old device cannot be a move destination for this conversation, even
after it registers a new boot. The server cannot stop a disconnected process
from having effects outside the server. The existing abort and retarget
rules still apply before activation.

## Drive a recorded move

The server schedules a forced move when the owner requests it. For a normal
recorded move, the server schedules work after it verifies the source stop
or replacement boot.

### The source stop of a normal move

Until a normal move has its proof, the source keeps working. It can renew its
lease and settle a started attempt until two minutes after the move was
recorded. Settlement expiry puts an attempt in doubt only for a forced move,
or after the source is proven stopped or replaced.

When the source has no attempt in delivery, the execution work feed gives the
source daemon a `moveSource` entry with the move ID and the source epoch.
Only the boot that holds the current binding gets it. The owned Codex pilot
stops taking deliveries, waits for a drain in progress, and stops the runtime.
After the provider confirms the stop, it sends
`POST /edge/v1/move.source-stopped` with its run lease, boot and runtime. The
proof releases the lease. The server answers `recorded`, `duplicate` or
`stale`; any mismatch is `stale`, and the pilot then releases the lease itself
and does not retry the proof. A work entry with `moveSource` never wakes
or claims the source, and it stops the pilot's lease retry. After the server
records the proof, the pilot keeps that epoch parked until a newer epoch
exists.

A move that gets no proof ends two minutes after it was recorded. The server
removes the move and restores admission to the source epoch. The source lease
and the attempt stay as they were, and the session stays where it is. The
owner can cancel a waiting move the same way with `edgeRunLease.cancelMove`.

After a proven stop, a failed driver leaves the session parked. Messages
wait. The owner chooses a computer with `edgeRunLease.chooseMoveDestination`,
which names the failed move and its revision. The owner can choose the same
destination, another computer, or the old computer: its runtime stopped
cleanly, so it gets a fresh epoch like any other destination. The driver
restores a prepared queue to the source epoch before it prepares the new
destination.

After the stop proof and before the destination prepares, the move copies
the files. The driver queues a `move_files` command on the source computer,
which copies the session's checkout to the destination with
`swarm remote push-files` and reports the copied folder. The destination
binding uses that folder. A failed copy, a result without a folder, or no
result in 30 minutes fails the move, so the session stays parked and the
owner picks a computer. Resuming on the same computer copies again; another
computer gets a new copy. The old computer and a forced move need no copy.
A destination daemon cannot prepare a normal move before its files moved.

The move options query reports a move with the session migration statuses:
`waiting_idle` while it waits for the turn, `transferring` from the source
stop until the files are copied, `switching` while the destination prepares,
`resuming` while it activates, and `failed` when the driver fails. The status
only moves forward, also on a retry. A cancelled or aborting move has no row,
so the screen shows no move for it.

The `move_files` command lives as long as the copy may take (30 minutes), not
the 5 minutes of other daemon commands. Its claim holds for that time, so a
second daemon on the source computer cannot run it again. The source daemon
runs it beside other commands. Each copy is one process group: the daemon
starts `swarm remote push-files --deadline` as the leader of a dedicated group
and says so with the `CAST_COPY_GROUP_LEADER` environment variable, and the
copy work runs in that same group. At the deadline the leader stops its own
group, so a copy that outlives its daemon still ends on time. Without that
variable, as when a person runs `push-files` by hand, it puts the copy work in
a group of its own and stops only that group. The deadline is the time at
which the daemon sent its claim request plus the time the server's claim answer
says is left, counted on the source computer's clock. Clock skew does not move
it, and a slow command ahead of the copy in the same batch does not move it
past the server's expiry. The daemon's own timeout comes 30 seconds after the
deadline, so the copy's deadline acts first. Nothing signals a group after its
leader exited.

A copy does not continue after its daemon restarts. A clean shutdown stops the
groups of the copies that this boot started. For each copy, the daemon makes
one report attempt with the error "the copy stopped because the daemon
restarted", and it does not release the claim. The server then fails the move,
and the owner uses Try again. If that one report attempt fails, the move fails
when the command expires at its 30-minute limit. A copy whose claim arrives
during the shutdown does not start, and it reports the same error. The daemon
never writes a `move_files` claim to the claims file, so the next daemon does
not release one. After a crash, the old copy ends at its deadline, and the
claim and the command expire with it.

The daemon drops a copy's claim only after the server accepted its result. A
result that the server does not accept is sent again, with a growing pause,
until it is accepted or the deadline passes. Each attempt has a timeout that
is not longer than the time that is left. The retry stops when shutdown
starts, and a shutdown also ends a pause between attempts.

A `move_files` command runs only with a granted claim: a claim request that
fails or is refused leaves the command for the next poll. Only the device the
command names can claim it, by the device its token is bound to, and a claim
holds against every other daemon. The server takes a `move_files` result only
from the boot that holds its claim on that device, and changes nothing for a
result that arrives after the row closed.

A forced move skips the copy. While a normal move runs, the owner can force it
only until its source stops or is replaced. Once the driver fails, the owner
can force the failed move (`forceMove` with `retry_failed_move`) to the same
computer or to another one, also when the source is gone. The driver then
drops a copy that did not finish and keeps a copied folder. The move screen
offers forced destinations only while a normal move waits for its source, or
after a move fails.

`recordOwnerDeviceMove` records a normal move for the session owner. It
refuses a session held for a safety review and a destination ID that is not
canonical. When the session already has a move, a request for the same
destination returns that move and schedules nothing new. It refuses a failed
move (the owner chooses a computer for it), a move that is being cancelled,
a forced move and a move to another destination.
`moveToRemote`, `runHere` and the dispatch `moveSessionToDevice` call it for a
fenced session that its owner moves to a named device. These entry points
queue no legacy transfer for a fenced session. The CLI flip
`devices.moveSessionToDevice` and the other legacy writers still refuse fenced
sessions.

The driver prepares the destination binding for its registered boot. The
destination daemon sees the binding in its authenticated execution work feed
and publishes readiness through its usual startup calls. Each scheduled
retarget step processes at most 100 messages with a 512 KiB scan budget.
Activation checks readiness again and transfers ownership in one transaction.

Each job names the move and its driver revision. The server ignores a job
when the move was aborted, replaced, or already advanced. It retries a step
up to ten attempts with exponential backoff capped at 30 seconds. The move
record keeps progress and the last failure. Activation fails without
transferring ownership if more than 100 linked triggers, or more than
512 KiB of trigger data, would need an atomic handoff.

After the driver fails, the session stays parked until its owner confirms a
device choice. Choosing the same device resumes the failed step with a fresh
retry budget if its prepared binding can still run on the current boot.
Otherwise, the driver retires that binding and restores its staged queue in
bounded pages before preparing a fresh epoch. Choosing a different device
uses the same retirement path. The request names the failed move and its
revision so a replay cannot restart a later failure. The source remains fenced throughout. The
abandoned runtime loses server authority, and its binding preserves any
evidence of a local runtime.

The completion receipt is visible for 30 seconds. The former runner must
still have access to the conversation to see it. The current owner can
choose another destination when the current device goes offline and the
receipt has expired.
