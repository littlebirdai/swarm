# Interest-Scope Sync State Machines

Interest-scope sync replaces team-wide fan-out with per-scope replication (`user:<id>`, `dir:<team>`, `project:<id>`, `channel:<id>`). Every scope on the client has one explicit lifecycle state driven by one transition function and one effect executor. No old team cursor is converted: a legacy `synclog:v1:team:<id>` cursor is reset and deleted.

## 1. Client Scope Lifecycle

States: `not_subscribed`, `subscribing`, `backfilling`, `refilling(page)`, `live`, `evicted`, `revoked`, `resubscribing`.

| State                                                                   | Event                    | Guard                                                                                     | Next State             | Effects                                                                                                                               |
| ----------------------------------------------------------------------- | ------------------------ | ----------------------------------------------------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `not_subscribed`                                                        | `SUBSCRIBE`              | Scope is in active candidates and not denied                                              | `subscribing`          | Add scope to `scopeSubscriptions.active` and `chunks`; no cursor stamped                                                              |
| `subscribing`                                                           | `HEAD_RECEIVED`          | `auth == authenticated` and `cursor == null` and `head.position > 0` and `head.floor == 0` | `backfilling`          | Start `getRange` from `0` before stamping cursor                                                                                      |
| `subscribing`                                                           | `HEAD_RECEIVED`          | `auth == authenticated` and `cursor == null` and `head.floor > 0`                         | `refilling(0)`         | Start paged `syncLog.scopeSnapshot(scope_key, after: null)` before stamping cursor                                                    |
| `subscribing`                                                           | `HEAD_RECEIVED`          | `auth == authenticated` and `cursor == null` and `head.position == 0`                     | `live`                 | Stamp `cursor = 0` (empty scope confirmed)                                                                                            |
| `subscribing`                                                           | `HEAD_RECEIVED`          | `auth == authenticated` and `cursor != null` and `head.floor > cursor`                    | `refilling(0)`         | Start paged `syncLog.scopeSnapshot(scope_key, after: null)`                                                                           |
| `subscribing`                                                           | `HEAD_RECEIVED`          | `auth == authenticated` and `cursor != null` and `cursor < head.position`                 | `backfilling`          | Fetch `getRange(from: cursor)`                                                                                                        |
| `subscribing`                                                           | `HEAD_RECEIVED`          | `auth == authenticated` and `cursor != null` and `cursor >= head.position`                | `live`                 | No fetch needed                                                                                                                       |
| `backfilling`                                                           | `RANGE_APPLIED`          | `authorized == true` and `resync == false` and `applied_position >= head.position`        | `live`                 | Apply rows, stamp `cursor = applied_position`, and stamp `syncLogScopeStamps[scope]`                                                  |
| `backfilling`                                                           | `RANGE_APPLIED`          | `authorized == true` and `resync == false` and `applied_position < head.position`         | `backfilling`          | Apply page, advance `cursor = applied_position`, continue fetching                                                                    |
| `backfilling`                                                           | `REFILL_START`           | `getRange` returned `resync: true` or `head.floor > cursor`                               | `refilling(0)`         | Start paged `syncLog.scopeSnapshot(scope_key, after: null)`; do not stamp cursor or `syncLogScopeStamps`                              |
| `backfilling`                                                           | `RANGE_APPLIED`          | `authorized == false`                                                                     | `revoked`              | Purge rows and detail rows, plant tombstone, clear cursor, remove from active/chunks, set deny window                                 |
| `refilling(page)`                                                       | `REFILL_PAGE`            | `status == "ok"` and `done == false`                                                      | `refilling(page + 1)`  | Upsert page rows, record `snapshotPosition` from page 0, accumulate seen IDs per table; do not prune or stamp cursor                  |
| `refilling(page)`                                                       | `REFILL_COMPLETE`        | `status == "ok"` and `done == true` and `latestHead <= snapshotPosition`                  | `live`                 | Upsert final page, prune held scope rows absent from seen IDs (respecting `NoLostLocalWrites`), stamp `cursor = snapshotPosition` and `syncLogScopeStamps` |
| `refilling(page)`                                                       | `REFILL_COMPLETE`        | `status == "ok"` and `done == true` and `latestHead > snapshotPosition`                   | `backfilling`          | Upsert final page, prune held scope rows absent from seen IDs (respecting `NoLostLocalWrites`), stamp `cursor = snapshotPosition`, fetch `getRange(from: snapshotPosition)` |
| `refilling(page)`                                                       | `HEAD_RECEIVED`          | `auth == authenticated` and `head.position > latestHead`                                  | `refilling(page)`      | Record `latestHead = head.position` so `REFILL_COMPLETE` catches concurrent writes via `getRange(from: snapshotPosition)`             |
| `refilling(page)`                                                       | `REFILL_REFUSED`         | `status == "revoked"`                                                                     | `revoked`              | Discard partial refill state, purge rows and details (ignoring pins), plant tombstone, clear cursor, remove from active/chunks        |
| `refilling(page)`                                                       | `REFILL_FAILED`          | `status == "unauthenticated" \| "unavailable"` or network/timeout error                   | `refilling(0)` (retry) | Discard partial refill state; keep prior `cursor` unchanged; NEVER stamp `cursor` or `syncLogScopeStamps`                             |
| `subscribing` / `resubscribing` / `backfilling` / `refilling` / `live`  | `RANGE_REFUSED`          | Scope is in an active state                                                               | `revoked`              | Purge rows and detail rows (ignoring pins), plant tombstone, clear cursor, remove from active/chunks, set deny window                 |
| `live`                                                                  | `HEAD_RECEIVED`          | `auth == authenticated` and `head.floor > cursor`                                         | `refilling(0)`         | Start paged `syncLog.scopeSnapshot(scope_key, after: null)`                                                                           |
| `live`                                                                  | `HEAD_RECEIVED`          | `auth == authenticated` and `head.position > cursor` and `head.floor <= cursor`           | `backfilling`          | Fetch `getRange(from: cursor)`                                                                                                        |
| `live`                                                                  | `HEAD_RECEIVED`          | `auth == authenticated` and `head.position <= cursor`                                     | `live` (same ref)      | No-op; return unchanged entry so the store does not churn                                                                             |
| `subscribing` / `resubscribing` / `backfilling` / `refilling` / `live`  | `EVICT_LOCAL`            | Scope left active candidates (grace expired, unpinned, unfollowed, or budget evicted)     | `evicted`              | Remove scope from `scopeSubscriptions.active` and `chunks`; evict unheld scope rows and detail rows (deriving held set from `active` minus scope) while protecting dirty rows; clear cursor; keep no tombstone |
| `subscribing` / `resubscribing` / `backfilling` / `refilling` / `live`  | `SCOPE_MISSING_IN_SWEEP` | `chunk.auth == authenticated` and scope requested in chunk and absent from `heads`        | `revoked`              | Purge rows and detail rows (ignoring pins), plant tombstone, clear cursor, remove from active/chunks, replicate removal to followers  |
| any                                                                     | `HEADS_UNAUTHENTICATED`  | `chunk.auth != authenticated` (`unauthenticated` or `unknown`)                            | unchanged              | Skip sweep; never revoke, purge, or stamp `syncLogScopeStamps`                                                                        |
| `evicted`                                                               | `SUBSCRIBE`              | Scope re-enters active candidates or view scopes                                          | `resubscribing`        | Re-add scope to `scopeSubscriptions.active` and `chunks` with `cursor = null`                                                         |
| `resubscribing`                                                         | `HEAD_RECEIVED`          | `auth == authenticated` and `head.floor > 0`                                              | `refilling(0)`         | Start paged `syncLog.scopeSnapshot(scope_key, after: null)` before stamping cursor                                                    |
| `resubscribing`                                                         | `HEAD_RECEIVED`          | `auth == authenticated` and `head.floor == 0` and `head.position > 0`                     | `backfilling`          | Backfill scope rows from `0` before stamping `cursor`                                                                                 |
| `resubscribing`                                                         | `HEAD_RECEIVED`          | `auth == authenticated` and `head.position == 0`                                          | `live`                 | Stamp `cursor = 0`                                                                                                                    |
| `revoked`                                                               | `SUBSCRIBE`              | Access restored (`denyUntil` elapsed or membership/denial cleared)                        | `resubscribing`        | Re-add scope to active/chunks to probe `getHeads`; clear tombstone only on authorized head                                            |
| `revoked`                                                               | `CLEAR_DENIAL`           | Explicit denial clear / rejoin                                                            | `not_subscribed`       | Clear tombstone and deny window; lift revocation excludes                                                                             |
| `revoked`                                                               | `LATE_COMMIT`            | Tombstone present                                                                         | `revoked`              | Commit gate drops write and rollback; rows stay absent                                                                                |

### Single-Writer Machine Rules

- **One effect executor**: `applyScopeMachineEventInDraft` is the sole writer of `scopeMachine`, `scopeSubscriptions.active`, `scopeSubscriptions.chunks`, `scopeSubscriptions.denied`, `scopeRevocations`, and `syncMeta["synclog:v1:*"]`. No slice helper may overwrite `draft.scopeSubscriptions = result.state` outside the machine.
- **No dead effects**: Every effect emitted by `transitionScopeState` has a real executor in `applyScopeMachineEventInDraft`. `SUBSCRIBE_HEADS` either updates `scopeSubscriptions.active` and `chunks` directly or is removed in favor of explicit `ADD_ACTIVE_SCOPE` / `REMOVE_ACTIVE_SCOPE` effects.
- **Self-contained eviction**: `EVICT_SCOPE_AND_DETAILS` derives the held scope set directly from `draft.scopeSubscriptions.active` (excluding the evicted scope) rather than depending on an optional caller-supplied `heldScopes` argument.
- **No stamp on failed warm refill**: If a warm scope (already holding a prior `syncMeta` cursor) starts a refill or range catch-up and that refill/range fails, `catchUp` MUST NOT call `stampCatchUpScope` (`syncLogScopeStamps[scope]`). Only a completed catch-up or completed refill stamps `syncLogScopeStamps`.

### Invariants

- **NoSkippedGap**: A scope cursor never advances past a position whose rows were not applied to the store.
- **NoStampWithoutFetch**: A scope in `subscribing`, `resubscribing`, or `refilling` never transitions to `live` without applying its rows (via `getRange` from `0` or a complete `scopeSnapshot`).
- **NoStaleRowsAfterRefill**: After a complete `scopeSnapshot`, no clean (non-dirty, non-protected) row that the server deleted or moved out of the scope remains in the client store.
- **SingleStatePerScope**: Every tracked scope occupies exactly one lifecycle state at any time.

## 2. Server Scope Snapshot (`syncLog.scopeSnapshot`)

Screen list queries (`taskWebList.webList`, `plans.webList`, `docs.webListPaginated`, `chat.listMessages`) filter by status, triage state, or thread depth, cap page counts, or scan outside the target project. They cannot produce an exact scope snapshot.

`syncLog.scopeSnapshot` is a dedicated, paged, complete server query for one scope:

```ts
syncLog.scopeSnapshot({
  scope_key: string,
  after?: { tableIndex: number; cursor: string | null } | null,
  limit?: number, // default 100, max 200
})
```

### Response Union

- `{ status: "ok", snapshotPosition: number, table: SnapshotTable, rows: SnapshotRow[], nextCursor: { tableIndex: number; cursor: string | null } | null, done: boolean }`
- `{ status: "revoked" }` — caller is authenticated but not authorized for `scope_key` (or the scope target no longer exists). Client transitions to `revoked`, never `live`.
- `{ status: "unauthenticated" }` — caller has no authenticated identity. Client treats as retryable failure, never `revoked` and never `live`.
- `{ status: "unavailable" }` — transient server/access unavailability. Client treats as retryable failure, never `revoked` and never `live`.

### Table Coverage and Indexes

Every scope walks a fixed, ordered list of tables using existing indexes, returning **every** accessible row whose home scope is `scope_key` (including `done`, `dropped`, `archived`, `abandoned`, non-active `triage_status`, and thread replies):

| Scope Kind | Ordered Tables | Index Used | Filter / Access Rule (identical to `getRange`) |
| --- | --- | --- | --- |
| `project:<id>` | `["tasks", "docs", "plans"]` | `by_project_id` on each table | `home_scope == scope_key` (or derived home scope) and `canAccessTask` / `canAccessDoc` / `canAccessPlan` |
| `channel:<id>` | `["chat_messages"]` | `by_channel_created` (`["channel_id", "created_at"]`) | Channel access/membership check (same as `getRange`); returns top-level messages AND thread replies (`thread_root_id != null`) |
| `dir:<team>` | `["projects", "tasks", "docs", "plans"]` | `by_workspace` (`workspace == "team:" + team`) | `projects`: `canAccessProject`; work tables: `home_scope == "dir:" + team` and `canAccess*` |
| `user:<id>` | `["projects", "tasks", "docs", "plans"]` | `by_workspace` (`workspace == "user:" + id`) | `home_scope == "user:" + id` and `canAccess*` (conversations stay owned by `inboxLists.listInboxSessions` positioned snapshot) |

### Paging Consistency Contract

1. **Page 0 anchor**: On page 0 (`after == null`), the server reads `sync_scope_heads` for `scope_key` in the same Convex query transaction as page 0 and returns `snapshotPosition = head?.position ?? 0`.
2. **Deterministic pagination**: Each page paginates `tables[tableIndex]` with `.paginate({ numItems: limit, cursor })`. When a table finishes (`isDone`), `nextCursor` advances to `{ tableIndex: tableIndex + 1, cursor: null }`, or `null` with `done: true` on the last table.
3. **Concurrent writes during paging**: Any mutation committed after page 0 appends a `sync_actions` entry at `position > snapshotPosition`.
   - The client stamps `cursor = snapshotPosition` (captured on page 0) ONLY after the final page (`done: true`) is applied and pruning finishes.
   - If `latestHead > snapshotPosition`, the machine transitions `refilling` → `backfilling` and replays `getRange(from: snapshotPosition)`, catching every insert, edit, and delete committed during paging.
   - If a row was inserted on page `k` and deleted before page `k + 1`, its delete action at `position > snapshotPosition` arrives in the follow-up `getRange(from: snapshotPosition)` and prunes it.
   - If a row was deleted or moved out of the scope before page 0 (below the floor), it is absent from all snapshot pages and is pruned on `REFILL_COMPLETE`.

## 3. Client Refill as Replace, Not Merge

During `refilling(page)`:

1. Each `REFILL_PAGE` upserts its rows into the store (respecting local pending field locks via `syncTable(..., { isDelta: true })`) and adds every returned row ID to an in-memory per-attempt `seenIds[table]` set.
2. No rows are pruned and no cursor is stamped while `done == false`.
3. On `REFILL_COMPLETE` (`done == true`):
   - Upsert the final page's rows and add their IDs to `seenIds[table]`.
   - For each table in the scope's snapshot table list, compute the prune set: every held row in the store whose `rowHomeScope` equals `scope_key` and whose ID is not in `seenIds[table]`.
   - Exclude any row protected by `NoLostLocalWrites`: active local `pending` (`field` / `include` on parent OR detail key `docDetails:<id>` / `taskComments:<id>`), active `outbox` protection (`_protectedOutboxRows()`), unseeded outbox (`_isOutboxProtectionReady() === false`), or unsent local chat state.
   - Delete the remaining unrepresented rows and their unpinned detail rows (`docDetails`, `taskComments`) as cache evictions (not authoritative deletes).
   - Stamp `cursor = snapshotPosition` atomically with the prune commit.
   - If `latestHead <= snapshotPosition`, transition to `live` and stamp `syncLogScopeStamps[scope]`.
   - If `latestHead > snapshotPosition`, transition to `backfilling` and immediately replay `getRange(from: snapshotPosition)`.
4. On `REFILL_REFUSED` (`status == "revoked"`): discard `seenIds`, transition to `revoked`, purge rows and details (ignoring pins), plant tombstone, clear cursor.
5. On `REFILL_FAILED` (`status == "unauthenticated" | "unavailable"` or error): discard `seenIds`, keep prior `cursor` unchanged, do NOT stamp `cursor` or `syncLogScopeStamps`, and retry on the next catch-up.

## 4. Cursor and Head Rules

States of a scope cursor: `none`, `lagging(cursor < head)`, `caught_up(cursor == head)`.

| State       | Event                      | Guard                                                        | Next State                          | Effects                                                                                                    |
| ----------- | -------------------------- | ------------------------------------------------------------ | ----------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `none`      | `LEGACY_TEAM_CURSOR_FOUND` | Saved `synclog:v1:team:<id>` exists                          | `none`                              | Delete legacy team cursor and reset scope; never convert                                                   |
| `none`      | `HEAD_SEEN(pos > 0)`       | Scope has no cursor and `floor == 0`                         | `lagging(0 < pos)`                  | Enter `backfilling`; fetch `getRange` from `0`; do not stamp `cursor = pos`                                |
| `none`      | `HEAD_SEEN(floor > 0)`     | Scope has no cursor and `floor > 0`                          | `refilling(0)`                      | Enter `refilling(0)`; run paged `scopeSnapshot`; do not stamp `cursor` until `REFILL_COMPLETE`             |
| `none`      | `HEAD_SEEN(pos == 0)`      | Scope has no cursor                                          | `caught_up(0 == 0)`                 | Stamp `cursor = 0`                                                                                         |
| `lagging`   | `PAGE_APPLIED(end)`        | `authorized == true` and all rows in `(cursor, end]` applied | `end >= head ? caught_up : lagging` | Stamp `cursor = end` atomically with row apply                                                             |
| `lagging`   | `PAGE_FAILED`              | Network or transient error                                   | `lagging`                           | Keep previous `cursor`; do not stamp `syncLogScopeStamps`; retry                                           |
| `caught_up` | `HEAD_SEEN(pos > cursor)`  | `pos > cursor` and `floor <= cursor`                         | `lagging`                           | Enter `backfilling`                                                                                        |
| `caught_up` | `HEAD_SEEN(floor > cursor)`| `floor > cursor`                                             | `refilling(0)`                      | Enter `refilling(0)`; run paged `scopeSnapshot`                                                            |
| any         | `EVICT_LOCAL`              | Scope left active candidates                                 | `none`                              | Clear `cursor` so re-entry must backfill or refill                                                         |
| any         | `REVOKE`                   | Authoritative refusal                                        | `none`                              | Clear `cursor`, purge rows and details, plant tombstone                                                    |

### Invariants

- **CursorMonotonicWhileLive**: While a scope remains `live`, `backfilling`, or `refilling` without eviction or revocation, `cursor` never moves backward.
- **CursorBoundedByApplied**: `cursor <= applied_position` always holds.

## 5. Eviction, Backfill, and Replicated Detail Evictions

`syncLog.getHeads({ scopes })` is a stateless Convex query: eviction is an **immediate local cache eviction** when a scope leaves the active candidate set (after the 60 s view grace window expires, on unpin/unfollow, or on 64-scope budget eviction).

- Eviction never plants a tombstone or exclude entry.
- Eviction never drops a row (parent or detail) with active local `pending` or `outbox` writes (`NoLostLocalWrites`), and evicts nothing while `_isOutboxProtectionReady() === false`.
- Eviction always clears the scope cursor so re-entry must backfill or refill before stamping a new cursor (`NoSkippedGap`).
- **Detail eviction replication**: `computeEvictionsForPurge` MUST include detail evictions (`docDetails`, `taskComments`) alongside their parent `docs` and `tasks` rows so the host replicates detail evictions as cache evictions rather than authoritative removals.

### Follower-Side Removal vs Eviction Cell

| Incoming Message on Follower | Guard on Follower Window | Effect on Follower Store |
| --- | --- | --- |
| Replicated **cache eviction** (`key`, `id`, `observed`) | Row has ANY local `pending` lock (`include` or `field` on `key:id` or `key:id:*`), OR `_protectedOutboxRows()` contains `key:id` (or its detail twin), OR `_isOutboxProtectionReady() === false`, OR `isDetailPinned(key, id)`, OR `holdsUnsentComment(row)` | **Skip removal**; keep follower's local row and unsent detail edit intact |
| Replicated **cache eviction** (`key`, `id`, `observed`) | Row is clean, unpinned, and matches `observed` | Delete local row (and unpinned clean detail row) without planting an exclude |
| Replicated **authoritative revocation** (`scopeRevocations`) | Scope is revoked | Purge parent and detail rows regardless of pins; plant scoped exclude; commit gate vetoes late writes |
| Replicated **authoritative removal** (`_applyReplicatedRemovals`) | `pending[key:id]?.type === "include"`, OR `isDetailPinned(key, id)`, OR `holdsUnsentComment(row)` | Skip removal |
| Replicated **authoritative removal** (`_applyReplicatedRemovals`) | Otherwise | Delete local row and drop its detail rows |

### Invariants

- **NoLostLocalWrites**: Neither local cache eviction nor replicated cache eviction ever drops a parent row or detail row that has an unacknowledged local `pending` lock or `outbox` write on that window.
- **ReentryRefillsRows**: Re-entering an `evicted` scope always backfills (`floor == 0`) or refills via `scopeSnapshot` (`floor > 0`) before marking the scope `live`.

## 6. Revocation, Tombstones, and Receipt Outbox Protection

States of scope access: `authorized`, `revoked_tombstoned`.
States of a receipt-envelope outbox row: `durable_protected`, `retired_unprotected`.

| State                | Event                      | Guard                                                                             | Next State            | Effects                                                                                                                                  |
| -------------------- | -------------------------- | --------------------------------------------------------------------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `authorized`         | `SERVER_REFUSED`           | `getRange` returns `authorized: false`, `scopeSnapshot` returns `revoked`, or authenticated chunk sweep omits scope | `revoked_tombstoned` | Purge parent rows and detail rows (including pinned rows), delete on disk, broadcast authoritative removal to followers, plant tombstone |
| `revoked_tombstoned` | `STORE_COMMIT_OR_ROLLBACK` | Row home scope has active tombstone                                               | `revoked_tombstoned`  | Commit gate vetoes write (`LATE_COMMIT`); rows remain absent                                                                             |
| `revoked_tombstoned` | `AUTHORIZED_HEAD_RECEIVED` | `auth == authenticated` and server returns scope in `heads` after deny window     | `authorized`          | Clear tombstone, enter `backfilling` / `refilling(0)` with `cursor = null`                                                               |
| `durable_protected`  | `ACTION_SETTLED_KEPT`      | Receipt malformed, binding stale, continuation incomplete, or row kept for replay | `durable_protected`   | Keep outbox protection active                                                                                                            |
| `durable_protected`  | `OUTBOX_ROW_RETIRED`       | Durable outbox row is retired from the outbox                                     | `retired_unprotected` | Clear outbox protection                                                                                                                  |

### Invariants

- **RevokedRowsStayGone**: While a scope is `revoked_tombstoned`, no parent row or detail row (pinned or unpinned) for that scope exists in memory or on disk.
- **OutboxProtectedWhileDurable**: Every unretired durable receipt outbox row retains its local store protection.

## 7. Auth Gating for Sweep

`syncLog.getHeads` carries a compact numeric auth flag `a: 1 | 0` (`1` = authenticated, `0` = unauthenticated) so the single-scope wire response stays within the 96-byte budget in `apps/web/perf/sync-budgets.ts` while providing a positive auth signal. `sweepAfterHeads` defaults `authState` to `unknown`, never `authenticated`.

States per chunk: `unknown`, `unauthenticated`, `authenticated`.

| State             | Event                        | Guard                                   | Next State        | Effects                                                           |
| ----------------- | ---------------------------- | --------------------------------------- | ----------------- | ----------------------------------------------------------------- |
| `unknown`         | `GET_HEADS_REPLY(a: 1)`      | Server confirmed caller identity        | `authenticated`   | Allow sweep of missing scopes in this chunk                       |
| `unknown`         | `GET_HEADS_REPLY(a: 0)`      | Server reported no authenticated caller | `unauthenticated` | Skip sweep; revoke nothing; stamp nothing                         |
| `authenticated`   | `GET_HEADS_REPLY(a: 0)`      | Transient auth loss or sign-out         | `unauthenticated` | Skip sweep; revoke nothing; stamp nothing                         |
| `authenticated`   | `GET_HEADS_REPLY(a: 1)`      | Server confirmed caller identity        | `authenticated`   | Sweep only scopes requested in this chunk and absent from `heads` |
| `unauthenticated` | `GET_HEADS_REPLY(a: 1)`      | Caller re-authenticated                 | `authenticated`   | Resume normal head processing and sweeps                          |
| any               | `GET_HEADS_LOADING_OR_ERROR` | Query undefined, failed, or missing `a` | `unknown`         | Skip sweep; revoke nothing; stamp nothing                         |

### Invariants

- **NoFalseRevocation**: An `unauthenticated`, `unknown`, or empty response without `a === 1` never revokes any scope in any chunk (including chunks 1..3 that do not contain `user:<id>`).

## 8. Chunked Heads

Scopes are partitioned deterministically into chunks of at most 16 scopes (up to 64 total across 4 chunks):

- Chunk 0 holds `user:<id>` and `dir:<team>` plus the first project/channel scopes.
- Chunks 1..3 hold remaining project/channel/view scopes.
- Each chunk issues its own `syncLog.getHeads({ scopes: chunkScopes })` query and tracks its own `{ authState, heads }`.

| Event                | Guard                                 | Effect                                                                                        |
| -------------------- | ------------------------------------- | --------------------------------------------------------------------------------------------- |
| `SCOPE_HEAD_BUMP(s)` | `s` is in chunk `k`                   | Only chunk `k`'s `getHeads` subscription invalidates and re-runs; chunks `j != k` do not wake |
| `CHUNK_SWEEP(k)`     | `chunk[k].authState == authenticated` | Only scopes assigned to chunk `k` and absent from `chunk[k].heads` are revoked                |
| `CHUNK_UNAUTH(k)`    | `chunk[k].authState != authenticated` | No scope in chunk `k` is revoked, regardless of chunk 0's state                               |

### Invariants

- **ChunkIsolation**: A head bump or unauthenticated reply in chunk `k` never revokes scopes in another chunk or falsely revokes scopes in chunk `k`.
- **BoundedChunkSize**: Every `getHeads` request contains at most 16 scopes and the total across chunks is at most 64.

## 9. Single-Writer Source Guard

`apps/web/store/__tests__/scope-machine.guard.test.ts` scans all production `.ts`/`.tsx` files in both `apps/web/` and `apps/mobile/` (excluding tests and build output) and fails on any forbidden write outside `apps/web/store/slices/scope-subscription-machine.ts` (and narrowly allowlisted slice plumbing):

1. **Dot property assignment**: `.scopeSubscriptions =`, `.scopeRevocations =`, `.scopeMachine =`.
2. **Bracket property assignment or delete**: `["scopeSubscriptions"]`, `["scopeRevocations"]`, `["scopeMachine"]` (single/double/backtick quotes) with `=` or `delete`.
3. **Object literal `setState`**: both explicit `setState({ scopeMachine: ... })` and ES6 shorthand `setState({ scopeMachine })`, `setState({ scopeSubscriptions })`, `setState({ scopeRevocations })`.
4. **Scope cursor helper calls**: `recordSyncMeta(...)` or `clearSyncMeta(...)` with literal `"synclog:v1:..."`, template `` `synclog:v1:...` ``, helper (`scopeMetaKey`, `syncLogScopeMetaKey`, `scopeMachineMetaKey`), OR a variable key in any file that imports a scope meta key helper.
5. **Direct `syncMeta` bracket writes or deletes**: `syncMeta[...] =` or `delete ...syncMeta[...]` (literal, template, or computed variable key) in any file outside the allowlist.
6. **Narrowed `inboxStore.ts` allowlist**: `apps/web/store/inboxStore.ts` is NOT blanket-exempt; only its non-scope `recordSyncMeta`/`clearSyncMeta` definitions and slice spread are permitted, and any direct write to `scopeMachine`, `scopeSubscriptions`, `scopeRevocations`, or `synclog:v1:*` fails the guard.
