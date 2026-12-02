# Inbox snapshot and log

[Sync convergence](./sync-convergence.md#c1-facts-and-channels) defines the row and fact writers. Its [working-set rules](./sync-convergence.md#c4-the-working-set) define admission, caps, and fold. The change below replaces the live list transport. It keeps these projection rules.

## Snapshot and replay

The sync host reads an authorized snapshot. The reply gives the viewer’s scope and the log position read in the same Convex transaction. The host merges the rows through the existing inbox applier. A replica can display its cache while the snapshot loads. The snapshot covers the window. The existing completeness crawl supplies older bodies after a cold boot or retention gap.

Read the published head before building the snapshot in the same transaction. A pending outbox revision has no published position yet. The drain gives it a position after this checkpoint, so a busy or disabled outbox does not block the snapshot.

The snapshot request and application share a per-scope queue with complete replay pages. If a page is still applying or fetching by ID, the snapshot waits before sending its request. Replay may still read ranges while the snapshot is in flight. This keeps the snapshot from overwriting a page's newer rows. A snapshot can stop waiting as soon as it is cancelled. Each replay read and page has a 20-second limit. An account change cancels the old work and clears the queue and its snapshot coverage.

A snapshot behind the cursor is discarded. The snapshot never rewinds or advances the shared cursor. The replica checks claims on omitted sessions before it replaces the live ID set, so an interrupted check can retry from the same set. For rows in the snapshot, replay at or below the checkpoint does not put older cargo on screen. An upsert at these positions refreshes the current row by ID when authorized, which also settles fields protected by a pending write during the snapshot. Normal replay continues for newer actions, uncovered rows and ownership or scope revocations. A pending revision that the snapshot already saw can publish later. Its cargo assigns field values, so the same values can land again without changing the row.

## Changes and coverage

Personal replay uses the authorized conversation entries for creation, status, rename, placement, and deletion. Existing cargo updates held rows. An entry without complete cargo uses the authorized by-ID path. Removing a co-owner logs a revocation in their personal scope. The replica checks current ownership through the authorized by-ID query. If the claim is gone, it clears the personal claim and keeps the cached row for team views. A row can also leave a bounded window while the viewer still owns it.

The log carries the stream fields of the inbox row: the preview of the last user message, the model, the effort, and the image preview. A writer patches these only when the value changes, so a streaming flush still makes no log action. The counters and timestamps that change on every flush stay off the log. The liveness overlay carries the ones that the row shows.

## Joined fields, capped windows, and children

The personal inbox no longer holds `listInboxSessions` open. The three inputs that the log did not carry before the cutover are closed as follows.

### Joined fields

The row reads `implementation_session` from the handoff child, `active_plan` from the plan, `active_task` from the task, the `workflow_run_*` fields from the run, the `handed_off_*_details` from the partner conversation, `role` from the org role, and the author and owner names from the users. A change to one of these documents does not change the conversation itself.

The change-tracked writer (`changeLog.ts`) closes this gap with [`lib/inbox-join.writes.ts`](../../apps/server/convex/lib/inbox-join.writes.ts). When a write changes the projection that a row reads from a plan, task, workflow run, org role, user, or related conversation, the writer finds the dependent conversations through an index and patches `joins_changed_at` on each. A write that leaves the projection unchanged stamps nothing. The patch goes through the same writer, so the log gets an ordinary conversation upsert with the new stamp as cargo.

`joins_changed_at` is an inbox row field. The web cargo planner (`lib/syncLogCargo.ts`) treats a changed stamp as a refetch trigger, so the replica reads the row again through the authorized by-ID path. That path uses the same enrichment as the list, so the refetched row matches the list row. A coalesced cargo that ships the same stamp again does not refetch, because the row already holds that value. A change to `owner_user_id`, the role IDs, the handoff IDs, or the nesting fields also triggers a refetch.

### Capped windows

The view selects the working set from the cache with the shared `selectWorkingSet`, so a new session that enters a capped window displaces the oldest row on screen without a log action for the row that left. The sync host also keeps the live window ID set current: after the snapshot applies, `trackInboxWindow` recomputes the set from the cache with the same selection (`inboxWindowIds` in `store/inbox/view/inbox-membership.ts`) when the sessions change, and settles the claims of rows that leave it as before.

A session can also enter a window through activity alone. The message flush writes only churn fields, so it makes no log action, and a replica that does not hold the row cannot learn of it from the log. The liveness overlay does name the row with its placement stamp. After the first authoritative rows, the host reads by ID each stamped overlay row that its cache does not hold (`unheldLivenessFetcher` in `useSyncInboxSessions.ts`). It skips rows that a pending write excludes, and it does not read again a row that the by-ID query refused. The multiplayer simulator (`inboxMultiWindowSim.test.ts`) converges every seed without the digest heal on this path.

### Children and owner chips

The by-ID path builds a nested subagent row with `buildSubagentChildRow`, the same builder that the list uses for children, and it reads the handoff child for a dismissed or stashed parent as the list does. The owner chip comes from `owner_user_id` and the owner user, which the refetch triggers above keep current. The server parity test (`apps/server/convex/inbox-join.writes.test.ts`) compares list rows and by-ID rows for a parent with a plan, a task, a run, a handoff child, a subagent child, a handoff partner, and an owner, before and after each source changes.

The handoff offer ("This session was handed off to an implementation session") reads the row of the session on screen from the store, so it does not depend on the live list. It still needs `implementation_session` on the row, which is a joined field. The offer starts to watch only after the window gets its first authoritative inbox rows: the first server list or snapshot in the sync host, or the replication snapshot in a follower. Thus a cached row that boot restores cannot make an offer. One window shows each offer: the focused window, else the sync host. Each pair of session and implementation session gets the offer one time only.

When a co-owner is removed, the log row and any pending outbox row in that person's scope lose their cargo and access stamp. A former co-owner who reads the log later gets an upsert without cargo, and the by-ID query refuses it.

## Digest and recovery

Keep the current overlay and digest during the first slice. The final feed carries an independent server digest at a log position and projection epoch. The replica compares at that position, with the same version, epoch, facts, and truncation. If replay has passed that position, wait for a newer digest. A mismatch requests a bounded repair and a new authorized checkpoint. A digest derived from the replica's own rows cannot serve as the server reference.

On reconnect, continue from the last cursor. If retention passed it, use the existing scope reset and completeness crawl. Cancel any in-flight snapshot and start a replacement for the new cursor generation. It retries failed reads, adds jitter to reconnect reads, and drops results after identity loss. Followers get the existing replicated session rows and view state. Only the host opens feeds. A new host checks its cursor and takes a snapshot if it has no valid checkpoint.

## Steady state

Every window that runs the full sync core (`useSyncCore`, on web and on the phone) reads one positioned snapshot and then follows the sync log. The snapshot is a bounded recovery read: at boot, after a scope reset, on reconnect, and on wake. No window holds the personal list subscription open. A desktop panel that runs without the sync core (the palette, the people window, the call panel, the agent dock) reads the list through the same bounded recovery reads when it acts as its own host, and replicates from the host otherwise. The liveness overlay, the digest, and the team feeds stay as they are.

### Local result

The [local probe](../../apps/web/scripts/inbox-log-probe.ts) uses the in-process Convex fixture and the client log applier.

```sh
bun apps/web/scripts/inbox-log-probe.ts subscription
bun apps/web/scripts/inbox-log-probe.ts snapshot
```

The fixture holds 24 recent personal sessions. It samples 30 title changes after one warm-up. Both arms include the liveness overlay, heads, and range. The probe omits duplicate subscription replies from the byte count.

| Total per run              | Live list | Snapshot and log |
| -------------------------- | --------: | ---------------: |
| Query executions           |       120 |               90 |
| Convex JSON response bytes | 2,522,208 |           14,217 |
| In-process query wall time | 127.52 ms |         70.50 ms |

The table gives the median of three runs per arm. It excludes bootstrap, socket framing, and network time. The probe verifies that every edited title reaches the client store. This fixture covers renames. Use the [socket and server baseline](./sync-measurements.md#socket-baseline) with more workloads before any rollout.
