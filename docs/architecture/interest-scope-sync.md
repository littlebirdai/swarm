# Interest-Scope Sync

Interest-scope sync replaces the team-wide fan-out with one change log per scope. The web client follows a set of scopes: `user:<id>`, `dir:<team>`, `project:<id>` and `channel:<id>`. For each scope it keeps a cursor into the server change log (`sync_actions`, with one head row per scope in `sync_heads`). It evicts scopes that it no longer shows. When the log floor passes a cursor, the client refills the scope from a paged snapshot (`syncLog.scopeSnapshot`) and replaces the rows that it holds for that scope.

This document is the specification for the build pass. It contains:

1. The server snapshot and its consistency proof (section 2).
2. The coverage of each scope kind, the indexes and the row shapes (section 3).
3. The client state machine as a state-by-event table, with one writer for each piece of state (sections 4 and 5).
4. Removal, replication and protection rules (section 6).
5. The heads wire format (section 7).
6. The single-writer source guard (section 8).
7. The census of every writer of the scope state today (section 9).
8. The observed traces and the TLA+ model (sections 10 and 11).
9. Coverage for each table cell (section 12) and open questions (section 13).

Paths that start with `apps/`, `packages/` or `platform/` name files on this branch. The census in section 9 names files that the later pull requests in this stack add; those paths start with `web/` and are relative to `apps/` at the tip of the stack (commit 858666c0c, branch `feat/interest-scope-cutover`).

## 1. Facts that the design depends on

Each fact has a source line or a test in `apps/server/convex/interest-scope-sync.trace.test.ts`.

| Fact                                                                                                                                                                                                                                               | Source                                                                                                                          |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Every mutation from `apps/server/convex/functions.ts` sends its sync actions through `sync_outbox`. A new slot has `position: 0`. The drain assigns the position about 25 ms later, or much later under lag.                                       | `apps/server/convex/syncOutboxWriter.ts:30-117`, `apps/server/convex/syncOutbox.ts:17-85`. Trace: "a save opens an outbox slot" |
| The drain allocates the next head position for each slot, so a write committed after a head read always gets a higher position than that read.                                                                                                     | `apps/server/convex/syncLog.ts:406-438`                                                                                         |
| Each entity has at most one action row for each scope. A new write moves that row to the new position and merges the cargo.                                                                                                                        | `apps/server/convex/syncLog.ts:458-570`                                                                                         |
| `getRange` already overlays a pending outbox slot on an action row in its range.                                                                                                                                                                   | `apps/server/convex/syncLog.ts:855-877`                                                                                         |
| The table is `sync_heads`. It holds `position` and `floor`. Retention deletes actions older than 30 days and raises the floor.                                                                                                                     | `apps/server/convex/schema/sync.tables.ts`, `apps/server/convex/syncLogPrune.ts`                                                |
| `chat_messages` is not in the change log. A channel scope has no actions, no outbox slots and head 0.                                                                                                                                              | `apps/server/convex/changeLog.ts:109-125`. Trace: "chat messages never reach the change log"                                    |
| `chat_messages.created_at` is patched after insert (`replyAsAnchor`), so `by_channel_created` is not a stable pagination key.                                                                                                                      | `apps/server/convex/chat.ts:6139-6162`                                                                                          |
| No table has an index on `home_scope`. `projects` has no `home_scope` field.                                                                                                                                                                       | `apps/server/convex/schema/*.tables.ts`                                                                                         |
| A docs page that loads more than 12 full documents runs out of memory (`TooMuchMemoryCarryOver`), because Convex loads `content`, `embedding` and `entries` before the code can strip them.                                                        | `apps/server/convex/docs.ts:1434-1450`, `apps/server/convex/webDocsPagination.ts:9`                                             |
| `scopesForChange` fans an action to `user:<owner>` for every owned row in any workspace, to `user:<assignee>` for a task, to every session owner for a conversation, and to the home scope (`project:` or `dir:`).                                 | `apps/server/convex/syncLog.ts:366-389` and the same function at the stack tip                                                  |
| The heads reply on this branch is 88 bytes for one scope at position 1 (measured with `bun apps/web/perf/sync-budgets.ts`). The stack adds `"a":1` (94 bytes). Each extra digit adds one byte, so a four-digit position breaks the 96-byte budget. | Trace: "the heads reply grows with the digits of its positions"                                                                 |

## 2. Server snapshot

### 2.1 Interface

```ts
syncLog.scopeSnapshot({
  scope_key: string,
  v: number,              // the snapshot protocol version the client knows
  attempt: string,        // client attempt id, echoed in every reply
  after: { table: number; cursor: string | null } | null,
})

syncLog.scopeSettle({
  scope_key: string,
  v: number,
  attempt: string,
  anchor: number,         // snapshotPosition from page 0
  from: number,           // anchor on the first call, nextFrom after that
})
```

Replies (both functions):

- `{ status: "ok", v, attempt, ... }`. For `scopeSnapshot`: `snapshotPosition` (page 0 only), `table`, `rows`, `next` (or `null`), `done`. For `scopeSettle`: `actions` (the `getRange` projection), `nextFrom`, `hasMore`, and on the last page `pending` (the pending outbox slots) and `head`.
- `{ status: "revoked" }`. The caller is signed in and may not read the scope, or the scope target does not exist.
- `{ status: "unauthenticated" }` or `{ status: "unavailable" }`. A transient failure. The client retries with backoff.
- `{ status: "restart", v }`. The server protocol version is not `v`, or the page cursor has an unknown format. The client restarts the refill from page 0 with the new version.
- `{ status: "resync" }` (`scopeSettle` only). The floor is above `anchor`. The client restarts the refill.
- `{ status: "busy" }` (`scopeSettle` only). The scope has more than 100 pending outbox slots. The client retries the settle with backoff.

`v` is `SNAPSHOT_PROTOCOL`, one integer on the server. It changes when the table order of a scope kind, a pagination index or the cursor format changes. The heads reply carries it too (section 7).

### 2.2 The consistency argument

Let `T0` be the time of the page 0 transaction and `H` the head position that page 0 reads in the same transaction (`snapshotPosition`). Let `Tk` be the time of page `k`, and `Ts` the time of the last settle transaction.

1. Each page shows the rows of its index range as of `Tk`. A write committed before `T0` is in every page.
2. A write committed after `T0` gets a position greater than `H` when it drains, because the drain allocates from a head that is at least `H` (`syncLog.ts:406-438`).
3. The settle pages read every action above `H` in position order. A coalesced row that moves to a new position during the settle moves above the part already read, so the last settle page reaches the head as of `Ts`.
4. The last settle page also reads every pending outbox slot of the scope (index `by_scope_pending`) in the same transaction. A write committed before `Ts` is drained (step 3) or pending (step 4).
5. The client composes, for each entity: the pending slot if one exists; else the latest action above `H`; else what the pages showed. A write after `T0` is in step 3 or 4 and is newer than any page. If no write after `T0` exists, the row did not change after `T0`, and the page value is current.

The composed set is therefore the scope membership at `Ts`. The client stamps `cursor = head` from the last settle page. Pending slots drain later at positions above that head, and `getRange` delivers them again; the merge patches are idempotent.

The settle read must include pending slots. Without them, a write committed before `Ts` but not yet drained is missing: a row moved in after its page was read is lost until the drain, and a held row moved out after its page was read is kept. The trace "a task moved between pages" shows both on the real handlers, and shows that the composition with pending slots is exact before the drain. The model configuration `scope-sync-no-pending-in-settle` shows the same counterexample.

A floor above `H` means that retention deleted actions above `H`. The settle then returns `resync` and the client restarts (model configuration `scope-sync-no-floor-restart`).

Prune set: the held rows of the scope that the composition does not contain, minus protected rows (section 6.3), minus rows that another subscribed scope claims by their local fields (section 6.4).

### 2.3 Pagination keys

Every snapshot table is paginated on an index whose fields do not change after insert, or on `by_home_scope`, whose only field changes only through a write that the log records:

- Order inside one index value is `_creationTime`, then `_id`. Both are immutable.
- A row that changes `home_scope` between pages is a write after `T0`. Step 5 corrects it.
- `chat_messages` is paginated on the new `by_home_scope` index, never on `by_channel_created`.

The trace "a doc deleted after its page" uses 11 pages of 12 docs and shows that a deleted doc stays in the pages and that the settle read removes it.

### 2.4 Page limits

| Table           | Rows per page | Reason                                                       |
| --------------- | ------------- | ------------------------------------------------------------ |
| `docs`          | 12            | Memory: the query loads full documents (`docs.ts:1434-1446`) |
| `plans`         | 25            | Heavy log fields (`progress_log`, `decision_log`, `entries`) |
| `tasks`         | 100           | `taskWebList.ts` read limit                                  |
| `projects`      | 100           |                                                              |
| `conversations` | 100           |                                                              |
| `chat_messages` | 100           |                                                              |

Every page also closes at 512 KiB of returned JSON and at 8 MiB of loaded document bytes, whichever comes first. A page always returns at least one row. A single row that is larger than the byte cap is returned thin with `partial: true`, and the client reads it through the byIds query.

## 3. Scope coverage, indexes and row shapes

### 3.1 New indexes and fields

- `tasks`, `docs`, `plans`: index `by_home_scope` on `["home_scope"]`.
- `projects`: new field `home_scope`, derived by the same `computeHomeScope` (`dir:<team>` for a team project, `user:<owner>` for a personal project), and index `by_home_scope`.
- `chat_messages`: index `by_home_scope` on `["home_scope"]`.
- `tasks`: index `by_assignee` on `["assignee"]`. The existing `by_assignee_updated` has the mutable `updated_at` as its second field.
- A backfill stamps `home_scope` on every row that lacks it before the client uses `scopeSnapshot` for that table. Until it finishes, `scopeSnapshot` for an affected scope returns `unavailable`.

### 3.2 Tables for each scope kind

The order of the tables is part of `SNAPSHOT_PROTOCOL`.

| Scope          | Tables in order and index                                                                                                                                                                    | Access check (the same rule as `getRange`)                          |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `project:<id>` | `tasks`, `docs`, `plans`, all on `by_home_scope = project:<id>`                                                                                                                              | `canReadSyncScope`, then `authorizedFor(stamp)` for each row        |
| `dir:<team>`   | `projects`, `tasks`, `docs`, `plans`, all on `by_home_scope = dir:<team>`                                                                                                                    | same                                                                |
| `user:<id>`    | `projects`, `tasks`, `docs`, `plans`, `conversations` on `by_user_id = id`; then `tasks` on `by_assignee = id`; then `session_owners` on `by_user = id` (each read returns its conversation) | same; the caller must be `id`                                       |
| `channel:<id>` | `chat_messages` on `by_home_scope = channel:<id>`, top-level messages and thread replies                                                                                                     | `canReadSyncScope` for the channel, without `team_id` (section 3.4) |

`user:<id>` covers exactly what `scopesForChange` fans to `user:<id>`: every row owned by `id` in any workspace (personal and team), every task assigned to `id`, and every conversation that `id` owns or co-owns. The lifecycle actions (`scope`, `member`, `session_owner`) carry no rows; the client applies them from the log as before. The client stamps the `user:` cursor only after the conversations tables are in the composition too. A row can appear in two tables of one scope (a task that `id` owns and is assigned to); the client deduplicates by id.

### 3.3 Row shapes

Snapshot rows are list rows, the same shape that the list queries and the log cargo give:

- `docs`: `stripDoc` removes `content`, `embedding` and `entries`. `display_title` is derived on the server for `plan_mode` docs before the strip, as `webGetByIds` does (`docs.ts:1340-1341`).
- `plans`: the `PAYLOAD_DENYLIST` fields are removed (`syncLog.ts:171-179`). `team_id` is not sent; the client derives it from `workspace`.
- `tasks`: the `PAYLOAD_DENYLIST` fields are removed. `comments` is not sent. `comment_count` is sent. The client builds `taskComments` only through the detail hooks.
- `conversations`: the inbox list row (the projection of `inboxLists.listInboxSessions`), without the denylist fields.
- `chat_messages`: the row without `embedding`, plus the reactions of the page and an `authors` map (`{ _id, name, is_bot }`), as `chat.listMessages` returns them. Silent agent rows (`isSilentAgentRow`, `packages/chat/src/agent.ts:31-39`) are not snapshot rows.

Heavy fields reach the client only through the detail collections (`docDetails`, `taskComments`, the plan detail query).

### 3.4 Channel scopes on the change log

`channel:` moves onto `sync_actions` and `sync_heads`. There is one log system.

- `chat_messages` becomes a tracked table of the write interceptor. `scopesForChange("chat_messages")` returns only the row's `home_scope` (`channel:<id>`).
- A reaction insert or delete (`chat_reactions`) writes a thin `upsert` of its message. The client reads the message through `chat.messagesByIds`, which returns the message, its reactions and its authors.
- A thread reply writes its own action and a thin `upsert` of its root, so the root's thread summary is read again.
- A message that becomes silent, or a hard delete, writes `delete`. A tombstone (`deleted_at`) is an `upsert` with the field.
- The channel access check must not read `team_id`. Today `canReadSyncScope` reads `channel.team_id` for `restricted:` channels (`apps/server/convex/lib/interestScopes.ts:60-72`). The build pass replaces it with the channel's `workspace` key and the `chat_channel_members` row. The team feature check uses the team named by the workspace key.

## 4. Client scope machine

### 4.1 State for each scope

One entry for each scope key in `scopeMachine[scope]`:

| Field       | Meaning                                                        |
| ----------- | -------------------------------------------------------------- |
| `state`     | One of the states in 4.2                                       |
| `epoch`     | Account epoch when the entry was made                          |
| `attempt`   | Refill attempt id: `<epoch>.<window id>.<counter>`             |
| `v`         | Snapshot protocol version of the current attempt               |
| `anchor`    | `snapshotPosition` of the current attempt                      |
| `page`      | Next snapshot page (`{ table, cursor }`) or `settle`           |
| `seen`      | Ids returned by the pages of the current attempt (memory only) |
| `fails`     | Consecutive failures                                           |
| `retryAt`   | Earliest time of the next request                              |
| `denyUntil` | End of the deny window after a revocation                      |

The cursor is `syncMeta["synclog:v1:<scope>"]`. It is persisted and replicated with the rows that it covers, in one commit.

### 4.2 States

`not_subscribed`, `subscribing`, `backfilling`, `refilling`, `settling`, `live`, `breaker`, `evicted`, `revoked`.

`resubscribing` from round 1 is removed: an evicted scope has no cursor, so it enters `subscribing` like a new scope.

### 4.3 State-by-event table

Only the sync host runs this table (section 5.2). "Restart" means: new `attempt`, `page = first`, `seen = {}`, `fails = 0`, next state `refilling`, request page 0. "Stale" means: the reply's `attempt` or `epoch` is not the entry's, or the window is not the host. A stale reply is dropped in every state, without any other effect.

| State            | Event                                    | Guard                                                           | Next                    | Effects                                                                                                                                         |
| ---------------- | ---------------------------------------- | --------------------------------------------------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `not_subscribed` | `SUBSCRIBE`                              | scope is a candidate and not denied                             | `subscribing`           | add to `scopeSubscriptions.active` and a chunk                                                                                                  |
| `subscribing`    | `HEAD(a=1)`                              | scope present, cursor null, `floor = 0`, `position > 0`         | `backfilling`           | `getRange(from 0)`; the log is complete when the floor is 0                                                                                     |
| `subscribing`    | `HEAD(a=1)`                              | scope present, cursor null, `floor > 0`                         | `refilling`             | Restart                                                                                                                                         |
| `subscribing`    | `HEAD(a=1)`                              | scope present, cursor null, `position = 0`                      | `live`                  | stamp cursor 0                                                                                                                                  |
| `subscribing`    | `HEAD(a=1)`                              | cursor set (from disk), `floor > cursor`                        | `refilling`             | Restart                                                                                                                                         |
| `subscribing`    | `HEAD(a=1)`                              | cursor set, `floor <= cursor`                                   | `backfilling` or `live` | `getRange(from cursor)` when `position > cursor`                                                                                                |
| `backfilling`    | `RANGE(ok)`                              | not stale                                                       | `backfilling` or `live` | apply the page and stamp `cursor = nextFrom` in one commit; `live` and `syncLogScopeStamps` when `hasMore` is false                             |
| `backfilling`    | `RANGE(resync)`                          |                                                                 | `refilling`             | Restart                                                                                                                                         |
| `backfilling`    | `RANGE(authorized: false)`               |                                                                 | `revoked`               | Revoke                                                                                                                                          |
| `backfilling`    | `RANGE(failed)`                          | `fails + 1 < 5`                                                 | `backfilling`           | `fails + 1`, `retryAt = now + backoff`; cursor unchanged                                                                                        |
| `backfilling`    | `RANGE(failed)`                          | `fails + 1 = 5`                                                 | `breaker`               | cursor unchanged                                                                                                                                |
| `refilling`      | `PAGE(ok)`                               | not stale, page is `page`                                       | `refilling`             | upsert the rows (section 6.1), add ids to `seen`, record `anchor` and `v` on page 0, advance `page`; never prune, never stamp                   |
| `refilling`      | `PAGE(ok, done)`                         | not stale                                                       | `settling`              | as above; request `scopeSettle(from anchor)`                                                                                                    |
| `refilling`      | `PAGE(restart)`                          |                                                                 | `refilling`             | Restart with the reply's `v`                                                                                                                    |
| `refilling`      | `PAGE(revoked)`                          |                                                                 | `revoked`               | Revoke                                                                                                                                          |
| `refilling`      | `PAGE(failed)`                           | `fails + 1 < 5`                                                 | `refilling`             | retry the same page after backoff; `seen` and `anchor` stay                                                                                     |
| `refilling`      | `PAGE(failed)`                           | `fails + 1 = 5`                                                 | `breaker`               | keep `seen`, `anchor` and `page`                                                                                                                |
| `settling`       | `SETTLE(ok, hasMore)`                    | not stale                                                       | `settling`              | keep the actions in memory; request the next settle page                                                                                        |
| `settling`       | `SETTLE(ok, last)`                       | not stale                                                       | `live`                  | one commit: apply the actions and the pending slots, prune (section 2.2), stamp `cursor = head`, stamp `syncLogScopeStamps`, persist, replicate |
| `settling`       | `SETTLE(resync)` or `SETTLE(restart)`    |                                                                 | `refilling`             | Restart                                                                                                                                         |
| `settling`       | `SETTLE(busy)` or `SETTLE(failed)`       | `fails + 1 < 5`                                                 | `settling`              | retry the settle from `anchor` after backoff                                                                                                    |
| `settling`       | `SETTLE(busy)` or `SETTLE(failed)`       | `fails + 1 = 5`                                                 | `breaker`               |                                                                                                                                                 |
| `settling`       | `SETTLE(revoked)`                        |                                                                 | `revoked`               | Revoke                                                                                                                                          |
| `breaker`        | `COOLDOWN_ELAPSED`                       | 5 minutes, or the network came back, or the page became visible | previous state          | `fails = 0`; one request (half open)                                                                                                            |
| `live`           | `HEAD(a=1)`                              | `floor > cursor`                                                | `refilling`             | Restart                                                                                                                                         |
| `live`           | `HEAD(a=1)`                              | `floor <= cursor < position`                                    | `backfilling`           | `getRange(from cursor)`                                                                                                                         |
| `live`           | `HEAD(a=1)`                              | `position <= cursor`                                            | `live`                  | none; return the same entry                                                                                                                     |
| active states    | `HEAD(a=1)` in `refilling` or `settling` | any                                                             | unchanged               | none; the settle covers every write after page 0                                                                                                |
| active states    | `HEAD(a=1)` in `backfilling`             | `floor > cursor`                                                | `refilling`             | Restart; the in-flight range reply becomes stale                                                                                                |
| any              | `HEADS(a=0)` or loading or error         |                                                                 | unchanged               | no sweep, no revoke, no stamp                                                                                                                   |
| active states    | `MISSING_IN_SWEEP`                       | chunk `a=1`, scope requested in that chunk, absent              | `revoked`               | Revoke                                                                                                                                          |
| active states    | `SCOPE_REMOVED` (log lifecycle action)   | the removed team is the scope's team                            | `revoked`               | Revoke                                                                                                                                          |
| any              | `SCOPE_ADDED` (log lifecycle action)     |                                                                 | unchanged               | the candidates may now include the team's scopes; `SUBSCRIBE` follows                                                                           |
| active states    | `EVICT`                                  | not a candidate after the grace window, or budget eviction      | `evicted`               | abort the attempt; Evict                                                                                                                        |
| `evicted`        | `SUBSCRIBE`                              | candidate again                                                 | `subscribing`           | as `not_subscribed`                                                                                                                             |
| `revoked`        | `SUBSCRIBE`                              | `denyUntil` passed or the denial was cleared                    | `subscribing`           | the tombstone stays until an authorized head arrives                                                                                            |
| `subscribing`    | `HEAD(a=1)` after a revocation           | scope present                                                   | as above                | clear the tombstone and the excludes, then as the `subscribing` rows                                                                            |
| `revoked`        | `LATE_COMMIT`                            | tombstone present                                               | `revoked`               | the commit gate drops the write                                                                                                                 |
| active states    | `DEMOTED`                                | this window lost the host lock                                  | unchanged               | drop `seen`; ignore every reply from now (they are stale by role)                                                                               |
| any              | `PROMOTED`                               | this window took the host lock                                  | see effects             | bump the attempt counter; for each scope: no cursor or `floor > cursor` → Restart; else `subscribing` with the replicated cursor                |
| any              | `HYDRATED_FROM_DISK`                     | boot                                                            | `subscribing`           | rows and cursor from disk (one transaction); attempts are never restored                                                                        |
| any              | `LEGACY_TEAM_CURSOR_FOUND`               | `synclog:v1:team:<id>` exists                                   | unchanged               | delete the key; never convert it                                                                                                                |
| any              | `SIGN_OUT` or account switch             |                                                                 | `not_subscribed`        | epoch + 1; clear every entry, cursor and row; every reply from the old epoch is stale                                                           |

"Active states" are `subscribing`, `backfilling`, `refilling`, `settling`, `live` and `breaker`.

**Revoke**: purge the parent rows and the detail rows of the scope, open details included; plant the tombstone and the excludes; clear the cursor and `syncLogScopeStamps`; remove the scope from `active` and its chunk; set `denyUntil`; persist; publish `scopeRevocations`. A revocation purge ignores protections by design: the account lost access.

**Evict**: remove clean rows of the scope that no other subscribed scope claims (section 6.4); keep protected rows; clear the cursor and `syncLogScopeStamps`; remove the scope from `active` and its chunk; persist the removals; replicate them as removals.

Backoff: 1 s, 2 s, 4 s, 8 s, then 16 s, with 20% jitter. The fifth consecutive failure opens the breaker.

### 4.4 Invariants

- **RefillExact**: a settle commit holds exactly the server rows of the scope at the settle read.
- **LiveExact**: in `live` with `cursor = head` and no pending slot, the host holds exactly the server rows of the scope, except rows with an unsent local write.
- **NoSkippedGap**: the cursor never passes a position whose actions were not applied in the same commit.
- **NoStampOnFailure**: a failure, a stale reply or a restart never stamps a cursor or `syncLogScopeStamps`.
- **SingleStatePerScope**: each scope has one state.

## 5. Writers

### 5.1 One writer for each piece of state

| State                                                                | The only writer                                                                                                         | Notes                                                                      |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `scopeMachine[*]`                                                    | `applyScopeMachineEventInDraft` (web `store/slices/scope-subscription-machine.ts`)                                      | through `transitionScope`                                                  |
| `scopeSubscriptions.active`, `.chunks`, `.denied`, `.graceDeadlines` | the same executor (effects `ADD_ACTIVE`, `REMOVE_ACTIVE`, `PLANT_TOMBSTONE`, `CLEAR_TOMBSTONE`)                         | the reconcile computes candidates and sends `SUBSCRIBE` and `EVICT` events |
| `scopeSubscriptions.viewScopes`, `.peerViews`, `scopeViewTargets`    | the view slice (`setScopeViewTargets`, `setPeerViewScopes`)                                                             | inputs to the candidates only; not machine state                           |
| `syncMeta["synclog:v1:*"]`                                           | the executor (effects `STAMP_CURSOR`, `CLEAR_CURSOR`, `DELETE_LEGACY_TEAM_CURSOR`)                                      | followers take it only through the replicated commit                       |
| `syncLogScopeStamps[*]`                                              | the executor (with `STAMP_CURSOR` when the scope becomes `live`, and with `CLEAR_CURSOR`)                               | replaces the raw `set()` in `stampSyncLogScope`                            |
| `scopeRevocations`                                                   | the executor (`REPLICATE_REVOCATION`, `CLEAR_TOMBSTONE`) on the host; `_commitReplicatedScopeRevocations` on a follower | the follower path calls the executor                                       |
| every key above, at sign-out                                         | the executor's `SIGN_OUT` event, then `clearProtectedInboxMemory`                                                       | the reset writes the fresh values that `SIGN_OUT` already produced         |

### 5.2 Roles

- Only the sync host sends `scopeSnapshot`, `scopeSettle`, `getRange` and `getHeads`. A solo window is its own host.
- A demoted window drops its attempts. Its replies are stale (their `attempt` names the old host window).
- A promoted window bumps its attempt counter and starts every scope from its replicated cursor. A scope without one, or with a floor above it, refills. In the model this is the rule that makes a separate role check redundant: a promotion bumps the attempt, so the old host's replies cannot pass the attempt check.
- Hydration from disk never restores an attempt.

## 6. Removal, replication and protection

### 6.1 Snapshot pages and other live scopes

A snapshot page upsert never overwrites a row that a log apply of another scope touched after this attempt began. Such a row is in another scope's log, which delivers each of its writes in order. The `user:` scope overlaps every other scope kind, so this rule matters in practice.

### 6.2 Removals are authoritative and persistent

A prune after a complete settle, a `delete` from the log, and an eviction are removals. Each one:

1. is written to IndexedDB in the same transaction as the cursor that it belongs to. The cache-eviction path (`apps/web/store/cache-eviction.ts`, `withoutEvictionPatches`) is not used for scope removals, so a removal does not come back on reload (model configuration `scope-sync-no-persist-prune`);
2. is replicated to followers as a real removal message (section 6.5) (model configuration `scope-sync-no-replicate-removal`);
3. never removes a protected row (section 6.3).

The replicated removal is the authoritative decision, not what the host kept. When the host keeps a row for its own unsent write, it still sends the removal; each follower applies its own protections. The first model run found this: without it, a follower that held a clean copy kept a deleted row after a failover.

### 6.3 Protected rows and deferred removals

A row is protected on a window when any of these is true on that window:

- a `pending` lock (`field` or `include`) on `key:id` or on its detail key (`docDetails:id`, `taskComments:id`);
- the outbox protection holds `key:id` or its detail (`_protectedOutboxRows`), or the outbox protection is not seeded yet (`_isOutboxProtectionReady() === false`);
- `isProtectedChatState(row)`;
- the id is a stub id (`temp_`, `team-stub-`, `chatstub-`, `projstub-`);
- `holdsUnsentComment(taskComments[id])` (the thread, not the parent row).

A removal that hits a protected row is **deferred**: the row stays, with a `removalDeferred` mark that is persisted with the row. When the protection clears, the mark applies the removal. A later upsert of the row clears the mark. A full replication snapshot sends a deferred row as a removal. Model: `deferred`, `diskDef`, `Ack`.

A revocation purge is the one exception. It removes protected rows (section 4.3, Revoke).

### 6.4 Rows that another scope claims

A prune or an eviction for scope `S` skips a row whose local fields put it in another subscribed scope (`scopesForChange` on the local row, minus `S`). That scope's log keeps the row current. The model follows one scope and does not cover this rule (section 13, question 3).

### 6.5 Follower message

A new replication update kind, `scopeRemoval`, carries `{ key, id, scope, cursor }` for parent rows and their details. `_applyReplicatedRemovals` handles it on the follower with the full set of protections from 6.3, using the same `computePurgeSet` checks that the host uses. Today `_applyReplicatedRemovals` checks only the include lock, the detail pin and `holdsUnsentComment` on the parent row; the build pass adds the field locks, the outbox protection, the readiness check, `isProtectedChatState`, stub ids and the thread check. `dropDetailsOfRemovedParents` keeps a detail that is pinned or dirty (section 6.6).

### 6.6 An open row that the server deleted or moved out

The parent row leaves every list. The open detail stays visible with a mark, "deleted" or "moved", until the person closes it. Then the detail is dropped. A detail is never orphaned without the mark (model rule `DetailHonest`, configuration `scope-sync-no-open-detail`). A revocation drops the open detail too (rule `RevokedGone`, configuration `scope-sync-no-pinned-purge`).

## 7. Heads wire format

The request carries the scopes of one chunk. The reply is aligned with the request:

```json
{ "a": 1, "v": 1, "h": [[1000000000, 999000000], null] }
```

- `a`: 1 when the caller is signed in, else 0 (then `h` is empty).
- `v`: `SNAPSHOT_PROTOCOL`.
- `h[i]`: `[position, floor]` for `scopes[i]`, or `null` when the caller may not read that scope.

One scope at position 1 is 25 bytes. One scope at position 1 000 000 000 with floor 999 000 000 is 42 bytes. The budget in `apps/web/perf/sync-budgets.ts` stays at 96 bytes. The budget script and the probe (`apps/web/scripts/sync-probe.ts`) change with the format in the build pass.

## 8. Single-writer source guard

A guard test in the web store (`web/store/__tests__/scope-machine.guard.test.ts`) scans the production `.ts` and `.tsx` files of `apps/web`, `apps/mobile` and `packages`, and `apps/web/scripts` and `apps/web/perf`. It excludes tests and build output. It fails on any of these outside the executor file:

1. A dot or bracket assignment or `delete` of `scopeMachine`, `scopeSubscriptions`, `scopeRevocations` or `syncLogScopeStamps`, or of a field of `scopeSubscriptions` other than `viewScopes` and `peerViews`.
2. `setState(...)` whose object names one of those keys, literally or as a shorthand property.
3. `recordSyncMeta` or `clearSyncMeta` whose key is a `synclog:` literal or template, a call to a scope key helper (`scopeMetaKey`, `syncLogScopeMetaKey`, `scopeMachineMetaKey`), or any variable in a file that imports one of those helpers.
4. `syncMeta[...] =` or `delete ...syncMeta[...]` with any key.
5. `syncTable("syncMeta", ...)` or `setState` with `syncMeta`.

Allowed, by file and function name (the guard checks the function too):

- `scope-subscription-machine.ts`: everything.
- `inboxStore.ts`: `recordSyncMeta` and `clearSyncMeta` definitions, which reject a `synclog:` key at run time; `clearProtectedInboxMemory`.
- `sync-replication.ts`: the replicated commit that applies `syncMeta` and `scopeRemoval` through `applyUpdatesToStore`.
- `inbox-hydration.ts`: the boot merge, which must send `HYDRATED_FROM_DISK` for each scope cursor it loads and must not merge a cursor that the machine deleted after boot started.
- the view slice functions for `viewScopes` and `peerViews`.

## 9. Census of the scope state writers

Paths are relative to `apps/` at the stack tip (858666c0c). "Disposition" is what the build pass does.

| Site                                                         | Key                                         | How                                              | Role     | Disposition                                                                                                     |
| ------------------------------------------------------------ | ------------------------------------------- | ------------------------------------------------ | -------- | --------------------------------------------------------------------------------------------------------------- |
| `web/store/slices/scope-subscription-machine.ts:626-654`     | `scopeMachine[scope]`                       | assign, rollback                                 | host     | executor; keep                                                                                                  |
| `web/store/slices/scope-subscription-machine.ts:667-683`     | `syncMeta` cursor, legacy team key          | whole-object replace, `delete`                   | host     | executor; keep                                                                                                  |
| `web/store/slices/scope-subscription-machine.ts:410-418`     | `syncMeta` cursor, `syncLogScopeStamps`     | `delete`                                         | host     | executor; keep                                                                                                  |
| `web/store/slices/scope-subscription-machine.ts:501-542`     | `scopeSubscriptions` active, chunks, denied | spread                                           | host     | executor; keep                                                                                                  |
| `web/store/slices/scope-subscription-machine.ts:571-576`     | `scopeRevocations`, `pending` excludes      | assign, `delete`                                 | host     | executor; keep                                                                                                  |
| `web/store/slices/scope-subscription-machine.ts:726-744`     | `pending`, `denied`, `scopeRevocations`     | `delete`                                         | host     | executor; keep                                                                                                  |
| `web/store/slices/scope-subscription-slice.ts:133`           | `scopeSubscriptions`                        | `= result.state`                                 | host     | move: the reconcile sends `SUBSCRIBE` and `EVICT` events only                                                   |
| `web/store/slices/scope-subscription-slice.ts:183-187`       | rows                                        | purge without an event                           | host     | delete; eviction runs only from `EVICT`                                                                         |
| `web/store/slices/scope-subscription-slice.ts:41,92`         | `scopeRevocations`, `pending`               | assign                                           | host     | move into the executor                                                                                          |
| `web/store/slices/scope-subscription-slice.ts:478-484`       | rows                                        | purge in `_commitScopeEvict`                     | host     | move into `EVICT`                                                                                               |
| `web/store/slices/scope-subscription-slice.ts:621-643`       | `scopeRevocations`, executor calls          | assign                                           | follower | keep the executor calls; move the assignment into the executor                                                  |
| `web/store/slices/scope-subscription-slice.ts:406,422`       | `scopeViewTargets`                          | assign                                           | both     | allowed (view input)                                                                                            |
| `web/store/slices/scope-subscription-slice.ts:705-717`       | `scopeSubscriptions.peerViews`              | spread                                           | host     | allowed (view input)                                                                                            |
| `web/store/slices/scope-subscription-slice.ts:720-749`       | `pending`; `purgeTeamScopeRows`             | `delete`                                         | none     | delete (no production caller)                                                                                   |
| `web/store/inboxStore.ts:12736-12769`                        | any `syncMeta[key]`                         | `recordSyncMeta`                                 | host     | keep; reject `synclog:` keys at run time                                                                        |
| `web/store/inboxStore.ts:11153-11157`                        | `syncMeta`, `syncLogScopeStamps`            | `clearSyncMeta`                                  | none     | reject `synclog:` keys at run time; it has no production caller                                                 |
| `web/store/inboxStore.ts:11196-11201`, `:8824`               | crawl and feed keys                         | `delete`                                         | host     | allowed (not scope keys)                                                                                        |
| `web/store/inboxStore.ts:14220-14225`                        | `syncLogScopeStamps`                        | raw `set()` in `stampSyncLogScope`               | host     | move into the executor                                                                                          |
| `web/store/inboxStore.ts:14789`                              | every key                                   | `setState(reset)` in `clearProtectedInboxMemory` | both     | keep; send `SIGN_OUT` first (callers `web/store/principalBoundary.ts:28`, `web/hooks/useCodecastSignOut.ts:23`) |
| `web/store/sync-replication.ts:447-479`                      | whole `syncMeta`                            | `syncTable("syncMeta", singleton)`               | follower | keep as the replicated commit; it applies rows and cursors in one update                                        |
| `web/store/sync-replication.ts:711-719`                      | evictions stripped from the tee             | `withoutEvictionPatches`                         | host     | change: scope removals are not cache evictions (6.2)                                                            |
| `web/store/inbox-hydration.ts:398`                           | `syncMeta` and more                         | `setState(updates)`                              | both     | keep; send `HYDRATED_FROM_DISK`; never resurrect a deleted cursor                                               |
| `web/store/persistence/collection-writer.ts:84-146`          | IndexedDB deletes                           | cache evictions kept on disk                     | host     | change: scope removals delete on disk                                                                           |
| `web/scripts/inbox-log-probe.ts:52`                          | `syncMeta` cursor                           | `recordSyncMeta(scopeMetaKey(...))`              | probe    | go through `transitionScope`                                                                                    |
| `web/scripts/sync-probe.ts:91-93`                            | `syncMeta` cursor                           | `recordSyncMeta(scopeMetaKey(...))`              | probe    | go through `transitionScope`                                                                                    |
| `web/hooks/use-sync-change-feed.ts`                          | through `transitionScope` only              | events                                           | host     | keep                                                                                                            |
| `web/hooks/use-scope-subscriptions.ts`                       | through slice actions                       | events                                           | host     | keep                                                                                                            |
| `platform/packages/engine/src/replicationRuntime.ts:163-183` | follower shadow                             | evicted ids removed from the shadow              | host     | keep for real cache evictions; scope removals do not use it                                                     |

The guard on the stack tip scans only `apps/web` outside `scripts` and `perf`, allows whole files, and does not see `syncLogScopeStamps`, computed `syncMeta` keys, `syncTable("syncMeta")` or `setState(reset)`. Section 8 closes those gaps.

## 10. Observed traces

`apps/server/convex/interest-scope-sync.trace.test.ts` runs the real Convex handlers with `convex-test`. The fixture has one team, two projects, 6 tasks, 130 docs and 5 plans in the main project, one task in the other project, one channel, and 9 messages sent through `chat.sendMessage`. The drain runs only when the test calls `syncOutbox.drain`. The snapshot and settle readers in the test are references for section 2; no production code uses them.

| Test                                                   | What it shows                                                                                                                                                                                                                                      |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a save opens an outbox slot at position 0              | `taskWebUpdate.webUpdate` leaves a pending slot at position 0; the head moves only when the drain runs.                                                                                                                                            |
| a task moved between pages                             | After page 0, one read task moves out and one earlier task moves in. The pages keep the first and miss the second. The settle read with pending slots is exact before the drain; the range alone is not. After the drain the range alone is exact. |
| a doc deleted after its page                           | 11 pages of 12 docs. A doc deleted after page 0 stays in the pages; the settle read removes it.                                                                                                                                                    |
| chat messages never reach the change log               | 9 messages; each has `home_scope = channel:<id>`; there are no actions or outbox slots for the channel scope; its head is 0.                                                                                                                       |
| the heads reply grows with the digits of its positions | Each digit of `position` or `floor` adds one byte to the current reply.                                                                                                                                                                            |

Run: `cd apps/server && bun test convex/interest-scope-sync.trace.test.ts`.

## 11. TLA+ model

`tests/models/ScopeSync.tla` models:

- two rows that move between the followed scope A and a second scope B, or are deleted;
- the outbox: a write opens a pending slot, the drain assigns the next position later, and coalescing keeps one action for each row;
- retention, which raises the floor and drops the actions below it;
- paging: page 0 (row 1, with the anchor), page 1 (row 2), then the settle read (actions above the anchor and pending slots);
- replies in flight that arrive late, after a restart, failover, reload or sign-out, fenced by attempt and account epoch;
- two windows: the host, and a follower that applies replicated changes with its own protections;
- local unsent writes with deferred removals, persisted with the row;
- an open detail of row 1 on window 1;
- reload from disk, sign-out to an account without access, failover, eviction, resubscription, revocation, transient failures and the circuit breaker;
- liveness: with weak fairness on the protocol steps, every behavior ends in a settled state (`Converges`).

The environment events share one budget (3 for the safety configurations, 2 for the liveness configuration), so every behavior becomes quiet.

| Configuration                     | Guard removed                               | Result                           |
| --------------------------------- | ------------------------------------------- | -------------------------------- |
| `scope-sync`                      | none                                        | all 7 invariants hold            |
| `scope-sync-liveness`             | none                                        | `Converges` holds                |
| `scope-sync-no-attempt-fence`     | accept a reply from an earlier attempt      | `RefillExact` fails              |
| `scope-sync-no-pending-in-settle` | settle read without pending slots           | `RefillExact` fails              |
| `scope-sync-no-floor-restart`     | settle when the floor passed the anchor     | `RefillExact` fails              |
| `scope-sync-no-persist-prune`     | prune kept on disk (cache eviction)         | `LiveExact` fails after a reload |
| `scope-sync-no-replicate-removal` | prune not replicated                        | `FollowerSynced` fails           |
| `scope-sync-no-follower-protect`  | follower removes its dirty row              | `NoLostLocalWrites` fails        |
| `scope-sync-no-dirty-protect`     | host prunes its dirty row                   | `NoLostLocalWrites` fails        |
| `scope-sync-no-open-detail`       | open detail left without the "deleted" mark | `DetailHonest` fails             |
| `scope-sync-no-epoch-fence`       | accept a reply from the previous account    | `NoCrossAccount` fails           |
| `scope-sync-no-pinned-purge`      | revocation keeps the open detail            | `RevokedGone` fails              |
| `scope-sync-no-breaker-cooldown`  | the breaker never closes                    | `Converges` fails                |

Run: `JAVA_HOME=/opt/homebrew/opt/openjdk bun tests/models/run-models.ts`.

The model has no role guard: a promotion bumps the attempt, so the attempt fence also rejects the old host's replies (section 5.2). The model does not cover the heads sweep and chunking; section 12 names the unit tests for them.

## 12. Coverage for each cell

"Model" names a model action or rule. "Trace" names a test in section 10. "Unit" is a test that the build pass writes next to the code.

| Section and cell                                               | Coverage                                                                                                         |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| 2.2 composition is exact at the settle read                    | Model `RefillExact` and three mutations; trace "a task moved between pages", "a doc deleted"                     |
| 2.2 asynchronous drain                                         | Model `Drain`; trace "a save opens an outbox slot"                                                               |
| 2.3 immutable pagination                                       | Trace "a doc deleted" (11 pages); unit: `by_home_scope` order across a `home_scope` change                       |
| 2.4 page limits                                                | Unit: 130 docs return 11 pages; a page stops at the byte caps                                                    |
| 3.2 `user:` coverage equals the fan-out                        | Unit: for a fixture of owned, assigned and co-owned rows, snapshot ids = ids of `user:` actions from 0           |
| 3.4 channel on the log                                         | Trace "chat messages never reach the change log" (today); unit after the change: 9 messages give 9 actions       |
| 3.4 no `team_id` in the channel check                          | Unit in `apps/server/convex/interest-scopes.access.test.ts`; the workspace access guard                          |
| 4.3 `subscribing` rows                                         | Unit on `transitionScopeState`; model `Restart` paths                                                            |
| 4.3 `backfilling` rows                                         | Model `CatchUp`; unit for each reply kind                                                                        |
| 4.3 `refilling` and `settling` rows                            | Model `RequestPage`, `RequestSettle`, `Receive`, `ApplyPage`, `ApplySettle`                                      |
| 4.3 stale replies                                              | Model `Fresh`, configurations `no-attempt-fence`, `no-epoch-fence`                                               |
| 4.3 failure, backoff and breaker                               | Model `Failed`, `Cooldown`, configuration `no-breaker-cooldown`; unit for the backoff times                      |
| 4.3 `PAGE(restart)` for a new protocol version                 | Unit; the model treats it as a restart                                                                           |
| 4.3 heads sweep, `a=0`, chunks                                 | Unit (round-1 coverage carried over); not in the model                                                           |
| 4.3 `EVICT`, resubscription                                    | Model `Evict`, `Resubscribe`                                                                                     |
| 4.3 revocation and tombstone                                   | Model `Revoke`, `Purge`, rule `RevokedGone`; unit for `LATE_COMMIT`                                              |
| 4.3 `DEMOTED`, `PROMOTED`                                      | Model `Failover`                                                                                                 |
| 4.3 `HYDRATED_FROM_DISK`                                       | Model `Reload`, configuration `no-persist-prune`                                                                 |
| 4.3 `SIGN_OUT`                                                 | Model `SignOut`, rule `NoCrossAccount`                                                                           |
| 4.3 `LEGACY_TEAM_CURSOR_FOUND`, `SCOPE_ADDED`, `SCOPE_REMOVED` | Unit                                                                                                             |
| 6.1 page does not overwrite another scope's newer row          | Unit; not in the model (one followed scope)                                                                      |
| 6.2 removal persisted and replicated                           | Model configurations `no-persist-prune`, `no-replicate-removal`; mount test for the IndexedDB delete             |
| 6.3 protections and deferred removals                          | Model `deferred`, `Ack`, configurations `no-dirty-protect`, `no-follower-protect`; unit for each protection kind |
| 6.4 rows claimed by another scope                              | Unit; not in the model                                                                                           |
| 6.5 follower `scopeRemoval` message                            | Model `FollowerApply`; unit in the replication tests                                                             |
| 6.6 open detail marked                                         | Model `DetailStep`, configurations `no-open-detail`, `no-pinned-purge`                                           |
| 7 heads format within 96 bytes                                 | `bun apps/web/perf/sync-budgets.ts`; trace "the heads reply grows"                                               |
| 8 source guard                                                 | The guard test itself, with a fixture file for each forbidden pattern                                            |

## 13. Open questions and recommendations

1. **Should a cold scope with floor 0 use `getRange(0)` or a snapshot?** Recommendation: `getRange(0)`. With floor 0 the log holds every action of the scope, and the range path is already proven. A snapshot is needed only when the floor is above the cursor.
2. **Does `user:` include conversations in the snapshot?** Recommendation: yes, as thin inbox rows. The `user:` log carries conversation actions, so the cursor cannot be stamped without them. The inbox list query then becomes a feeder for display order only.
3. **The prune rule for rows claimed by another subscribed scope (6.4) is not in the model.** Recommendation: build it with unit tests first, and extend the model to two followed scopes only if a unit test finds a case that the argument in 6.1 and 6.4 does not cover. A second followed scope adds a second machine, page set and settle reply to every state; we estimate that this puts the safety configuration past the 120-second limit of the runner.
4. **Does eviction persist its removals?** Recommendation: yes. An evicted scope has no cursor, so its rows on disk are never corrected until the scope comes back; removing them keeps the disk bounded and the same as memory.
