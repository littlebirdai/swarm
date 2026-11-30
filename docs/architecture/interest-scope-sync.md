# Interest-Scope Sync

Interest-scope sync replaces the team-wide fan-out with one change log per scope. The web client follows a set of scopes: `user:<id>`, `dir:<team>`, `project:<id>` and `channel:<id>`. For each scope it keeps a cursor into the server change log (`sync_actions`, with one head row per scope in `sync_heads`). It evicts scopes that it no longer shows. A scope without a cursor, or whose cursor is below the log floor, is refilled from a paged snapshot (`syncLog.scopeSnapshot`), settled against the log (`syncLog.scopeSettle`), and the client replaces the rows that it holds for that scope.

This document is the specification for the build pass. Section 15 maps every finding of the fourth review to the section that resolves it, section 16 every finding of the fifth, and section 17 every finding of the sixth.

Paths that start with `apps/`, `packages/` or `platform/` name files on this branch. Two files are cited at the tip of the stack (branch `feat/interest-scope-cutover`, restacked on main at `a53f9993c`), where a later pull request in this stack last changed them: `platform/packages/engine/src/middleware.ts` (2,689 lines; #390) and `platform/packages/engine/src/replication.ts`. Section 10 also names files that the later pull requests add; those paths start with `web/` and are relative to `apps/` at the tip of the stack. Line numbers at the tip were checked after the restack.

Contents:

1. Facts the design depends on
2. Server snapshot and settle read
3. Scope coverage, indexes, row shapes and reset
4. Channel scopes on the change log
5. Client scope machine
6. Removal, persistence, replication and protection
7. Open rows that leave the store
8. Heads wire format
9. Single-writer source guard
10. Census of scope state writers
11. Observed traces
12. TLA+ models
13. Coverage for each cell
14. Open questions
15. Resolution of the fourth review
16. Resolution of the fifth review
17. Resolution of the sixth review

## 1. Facts the design depends on

| Fact                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Source                                                                                                                                                                                                                                                                            |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every mutation from `apps/server/convex/functions.ts` sends its sync actions through `sync_outbox`. A new slot has `position: 0`; the drain assigns the position about 25 ms later, or later under lag.                                                                                                                                                                                                                                                                                                                                                  | `apps/server/convex/syncOutboxWriter.ts:30-117`, `apps/server/convex/syncOutbox.ts:17-85`; trace 1                                                                                                                                                                                |
| The drain allocates the next head position, so a write committed after a head read gets a higher position than that read.                                                                                                                                                                                                                                                                                                                                                                                                                                | `apps/server/convex/syncLog.ts:406-438`                                                                                                                                                                                                                                           |
| Each entity has at most one action row for each scope. A new write moves that row to the new position and merges the cargo.                                                                                                                                                                                                                                                                                                                                                                                                                              | `apps/server/convex/syncLog.ts:458-570`                                                                                                                                                                                                                                           |
| A co-owner removal strips the cargo and access of the pending conversation slot and emits `session_owner` / `session-owner:<conversationId>` / `scope_removed`. Adding a co-owner emits a thin conversation `upsert`, never `scope_added`.                                                                                                                                                                                                                                                                                                               | `apps/server/convex/changeLog.ts:233-253,627-683`                                                                                                                                                                                                                                 |
| `getRange` returns `{ actions: [], nextFrom: from, hasMore: false }` with no auth flag when there is no user.                                                                                                                                                                                                                                                                                                                                                                                                                                            | `apps/server/convex/syncLog.ts:744-746`                                                                                                                                                                                                                                           |
| `chat_messages` is not in the change log; a channel scope has no actions and head 0. `insertChatMessage` stamps `home_scope`, and `slackSync.ts` patches chat rows directly with `ctx.db.patch`.                                                                                                                                                                                                                                                                                                                                                         | `apps/server/convex/changeLog.ts:109-125`, `apps/server/convex/lib/chatRows.ts:9-20`; trace 8                                                                                                                                                                                     |
| `chat.listMessages` returns roots and broadcast replies by `created_at`, keeping `!isSilentAgentRow(r) \|\| isClosedAgentPlaceholder(r)`. `replyAsAnchor` moves an older row's `created_at` to now.                                                                                                                                                                                                                                                                                                                                                      | `apps/server/convex/chat.ts:891-964,6139-6162`, `packages/chat/src/agent.ts:31-50`                                                                                                                                                                                                |
| Private and DM channels store `workspace: "restricted:<channelId>"`. `canAccessChannel` and `canReadSyncScope` read `channel.team_id`.                                                                                                                                                                                                                                                                                                                                                                                                                   | `apps/server/convex/chat.ts:1580,1934`, `apps/server/convex/chatAccess.ts:85-175`, `apps/server/convex/lib/interestScopes.ts:56-90`                                                                                                                                               |
| Task comments live in `task_comments`. `insertTaskComment` inserts the comment and then patches the task's `updated_at` and `last_comment_at` itself. Three more server paths patch a `task_comments` row and then the task's stamps themselves: `taskCommentRepair.restoreSessionAuthor`, `signals.ts` `tallyMove` and `foldMoveNotes`. `adminDeleteTask` deletes a task's comments and then the task in one mutation. The write interceptor tracks `conversations`, `tasks`, `docs`, `plans` and `projects` only.                                      | `apps/server/convex/lib/taskComments.ts:80-111`, `apps/server/convex/taskCommentRepair.ts:32-34`, `apps/server/convex/signals.ts:2160-2166,2210-2212`, `apps/server/convex/taskWebUpdate.ts:428-440`, `apps/server/convex/functions.guard.test.ts:15`; trace 11                   |
| `recomputeWorkspaceForConversation` computes a linked row's next `home_scope` and patches `workspace` and `home_scope` itself, so it is a second writer of `home_scope` next to the interceptor, which stamps the field only when a write leaves it out.                                                                                                                                                                                                                                                                                                 | `apps/server/convex/lib/access.ts:323-344` (`:322-337` at the stack tip), `apps/server/convex/changeLog.ts:299,420`; trace 11                                                                                                                                                     |
| Every byIds query returns an empty list when there is no user, which a reader cannot tell from authorized absence.                                                                                                                                                                                                                                                                                                                                                                                                                                       | `apps/server/convex/taskWebList.ts:299-300`, `apps/server/convex/docs.ts:1283-1284`, `apps/server/convex/plans.ts:1896-1897`, `apps/server/convex/projects.ts:340-341`, `apps/server/convex/inboxShelves.ts:487-488`; trace 10                                                    |
| `threadSummariesFor` leaves out a root that is deleted or has no live reply. `updateTaskStatus`, `updateTask`, `updatePlan`, `updateProject` and `updateDoc` find no row once it moved into `removedRows` and produce no patch, yet the engine dispatches them.                                                                                                                                                                                                                                                                                          | `apps/server/convex/chat.ts:1030-1047`; `apps/web/store/slices/tasks-slice.ts:313-348`, `apps/web/store/slices/plans-projects-slice.ts:225-289`, `apps/web/store/slices/docs-slice.ts:150-195`; `platform/packages/engine/src/middleware.ts:2357-2361,2426-2428` (stack tip)      |
| A `perWindow: true` registry entry is a `kind: "collection"` table keyed on `_id`: the SQLite writer drops a row whose `_id` differs from its key and the native writer skips a row without one. `host.tee` runs synchronously inside `_setIDBWrite` in `becomeElectedHost`. A follower's `mut` carries whole rows.                                                                                                                                                                                                                                      | `apps/web/store/clientSyncRegistry.ts:150-179`, `apps/web/store/persistence/sqlite/collections.ts:111`, `apps/web/store/idb-cache.native.ts:276`, `apps/web/store/sync-replication.ts:704-721` (stack tip), `platform/packages/engine/src/replication.ts:20-26,56-58` (stack tip) |
| The SQLite cache spec (#381, `sqlite-client-cache.md` in `docs/architecture/` on its branch) owns the lifecycle of a SQLite file: a file is identified by its epoch `(schemaVersion, accountEpoch, generation, principal)`; a file whose `user_version` differs is never changed in place, the window rotates to a fresh file (M4); an older-schema window never attaches to, follows or overwrites a newer one (M13, `NoSchemaRollback`). The dispatch outbox, the pending entries and `meta` live in IndexedDB `codecast-durable-v1`, never in SQLite. | #381 at `e51ec7069`: section 1 and its invariants, 7.1 table, M4, M12, M13, M16; its `SqliteOwnership.tla` rule `NoSchemaRollback`                                                                                                                                                |

| byIds rows are enriched: tasks by `enrichTasks(ctx, userId, rows)`, docs by author and plan joins, plans by `enrichPlansWithLiveness`. `getInboxSessionsByIds` admits a conversation when the caller runs it or has a `session_owners` row, and its status is `active` or `completed`. | `apps/server/convex/lib/taskEnrich.ts:81-85`, `apps/server/convex/taskWebList.ts:309`, `apps/server/convex/docs.ts:1280-1360`, `apps/server/convex/plans.ts:1893-1930`, `apps/server/convex/inboxShelves.ts:484-520` |
| A disk delete passes only through `deleteAllowed`. Dexie writes each collection in its own transaction; `syncMeta` is one `db.meta` row that the liveness lane writes up to 60 s later from rows and state it captured earlier. | `apps/web/store/idb-collection-diff.ts:40-126`, `apps/web/store/persistence/collection-writer.ts:81-232`, `apps/web/store/persistence/idb-liveness-lane.ts:165-263` |
| The dispatch outbox is one Dexie table per origin and account; `enqueueDispatch` and `removeDispatch` write it and post nothing. | `apps/web/store/persistence/outbox.ts:19-62` |
| A follower persists only `perWindow` keys. The replication channel is `codecast-replication-v1:<version>:<principalId>`. | `apps/web/store/storage-transport.ts:4-38,140-152` |
| Bumping `CACHE_SCHEMA_VERSION` keeps every Dexie table and `db.meta` key; a new SQLite `VERSION` makes `openSchema` throw; the native cache has no stored version. | `apps/web/store/persistence/db.ts:46`, `apps/web/store/persistence/sqlite/schema.ts:20-30`, `apps/web/store/idb-cache.native.ts:1157` |
| A solo window runs as host without the Web Lock until a snapshot demotes it; `becomeElectedHost` starts the host and calls `persistSkipped` at once. Shared detail writes already require `holdsLock === true`. | `apps/web/store/sync-replication.ts:105-110,651-726` |
| The heads reply on this branch is 88 bytes for one `user:` scope at position 1. Each digit adds a byte. | trace 9 |

## 2. Server snapshot and settle read

### 2.1 Interface

```ts
type SnapshotCursor = {
  t: number;         // index of the table in the scope kind's table list
  c: number | null;  // key of the last row SCANNED in table t (_creationTime,
                     // or created_at for the channel timeline); null = start
  s: string[];       // ids already scanned with key === c
  n: number;         // admitted rows returned so far from a windowed table
  w: number | null;  // window floor once known (3.4)
};

syncLog.scopeSnapshot({
  scope_key: string, v: number, attempt: string,
  after: SnapshotCursor | null,
}) => SnapshotReply

type SnapshotReply =
  | { status: "ok"; v: number; attempt: string;
      snapshotPosition?: number;      // page 0 only
      pages: { table: SnapshotTable; rows: Row[]; extra?: ChatExtra }[];
      windowFloor: number | null;
      next: SnapshotCursor | null;
      done: boolean }
  | { status: "revoked" | "unauthenticated"; attempt: string }
  | { status: "restart"; v: number; attempt: string };

type SnapshotTable = "projects" | "tasks" | "docs" | "plans" | "assigned_tasks"
                   | "conversations" | "session_owners" | "chat_timeline";

type ChatExtra = {
  reactions: ChatReactionRow[];          // every reaction of the page's messages
  authors: { _id: string; name: string; is_bot: boolean }[];
  threads: ChatThreadSummaryRow[];       // summaries of the page's roots, with channel_id
};

syncLog.scopeSettle({
  scope_key: string, v: number, attempt: string,
  anchor: number, from: number,
}) => SettleReply

type SettleReply =
  | { status: "ok"; v: number; attempt: string;
      actions: RangeAction[]; nextFrom: number; last: false }
  | { status: "ok"; v: number; attempt: string;
      actions: RangeAction[]; nextFrom: number; last: true;
      pending: PendingSlot[]; lifecycle: LifecycleSlot[]; head: number }
  | { status: "resync" | "busy" | "revoked" | "unauthenticated"; attempt: string }
  | { status: "restart"; v: number; attempt: string };
```

- One `scopeSnapshot` call fills its budget (2.6) across tables. When a table ends, the call continues with the next table. `pages` holds one entry for each table that returned rows.
- A call that reaches the scan limit before it returns a row returns `{ pages: [], done: false, next }`, where `next` holds the last scanned key. A scope with no rows returns `{ pages: [], done: true, next: null }`.
- `scopeSnapshot` checks `canReadSyncScope` on every call and returns `restart` when `v` is not `SNAPSHOT_PROTOCOL` or the cursor does not parse.
- `scopeSettle` checks `canReadSyncScope` and `floor > anchor` (then `resync`) on every call. A call holds at most 200 actions and closes before its JSON passes 1 MiB. `last` is true when no action is left above `nextFrom`. The last call reads the pending slots of the scope (`by_scope_pending`, `take(501)`); more than 500 returns `busy`.
- `syncLog.getRange` returns `{ status: "unauthenticated" }` when there is no user.
- Every byIds query answers `{ status: "unauthenticated" }` when there is no user, never an empty list: `taskWebList.webGetByIds`, `docs.webGetByIds`, `plans.webGetByIds`, `projects.webGetByIds`, `inboxShelves.getInboxSessionsByIds`, `chat.messagesByIds` and `chat.reactionsByIds`. With a user each returns `{ status: "ok", ... }` with the fields it has today; `plans.webGetByIds` and `projects.webGetByIds`, which return a bare array today, return `{ status: "ok", plans }` and `{ status: "ok", projects }`.
- There is no `unavailable` reply. A transient server error is a thrown query error, which the machine treats as a failure (5.4).
- `SNAPSHOT_PROTOCOL = 1` at the start. It changes when a table list, an index, a row shape or the cursor format changes.

### 2.2 The consistency argument

Let `T0` be the time of the page 0 transaction and `H` the head read there. Let `Tk` be the time of call `k` and `Ts` the time of the last settle call.

1. Each snapshot call shows its index ranges as of `Tk`. A write committed before `T0` is in every call.
2. A write committed after `T0` gets a position above `H` when it drains.
3. Settle calls read the actions above `H` in position order; a coalesced action that moves during the settle moves above the part already read, so the last call reaches the head as of `Ts`.
4. The last call reads every pending slot in the same transaction, so a write committed before `Ts` is drained (step 3) or pending (step 4).
5. For each entity the client takes the pending slot, else the newest action above `H`, else what the snapshot showed.

The composition is the scope membership at `Ts`. A row whose index value changed between calls changed through a logged write after `T0`, so step 5 corrects it. A `busy` or failed settle call is retried from its own `from`, never from the anchor.

Model: `ScopeSync.tla`, rule `RefillExact`; traces 2, 3 and 5.

### 2.3 Settle projection, pending slots and lifecycle slots

- **Actions** are projected by `projectAction(row, viewer, true)` as `getRange` does, except channel entities (4.2). A projected `delete` carries no cargo (trace 5).
- **Pending slots** are `PendingSlot = { entity_type, entity_id, op: "upsert" | "delete", parent_id?: string }`, with no cargo. `parent_id` is the message id of a reaction slot, and the root id of a thread-reply slot (4.3). An `upsert` slot is projected through `projectAction` on its `access` stamp; a caller who may not read it gets `op: "delete"`. A slot without `access` (as after a co-owner removal) is an `upsert` that the byIds read decides.
- **Lifecycle slots** are `LifecycleSlot = { entity_type: "scope" | "member" | "session_owner", entity_id, events: ("scope_added" | "scope_removed")[] }`.
- **Co-owners.** A `session_owner` entry `session-owner:<C>` with `scope_removed` puts conversation `C` in the byIds read of 2.4, whatever else the read holds for `C`. `getInboxSessionsByIds` decides: returned keeps `C`, omitted removes it.
- `scope` events are applied after the commit, in order, as `SCOPE_ADDED` and `SCOPE_REMOVED` machine events. `member` events occur only in `team:` scopes, which the cutover retires; a settle read ignores them.

### 2.4 The byIds read before a commit

The store keeps `logApplySeq`, a window counter, and `lastLogApply: Map<rowKey, { seq, writer }>` (6.1). Before a settle commit, and before a range commit that holds deletes or thin upserts, the client:

1. records `requestStartSeq = logApplySeq` when a page, settle or range request is **sent**, never after it returns: another scope's log action can land while the request is in flight, and that write is what the answer may be older than. A settle of several pages records one `requestStartSeq` per call, and each action is checked against the start of the call that returned it (`ScopeOverlap.tla` runs one settle page). It records a separate `byIdsStartSeq = logApplySeq` when the **byIds** request itself is sent, and refreshes that value whenever `AUTH_RESTORED` reissues the read;
2. runs one batched byIds read (`apps/web/hooks/sync-feed-rows.ts:35-80`, 300 ids per call; `chat.messagesByIds` and `chat.reactionsByIds` for channel entities) for:
   - every `upsert` without full cargo;
   - every `delete`;
   - every full-cargo upsert of a page or range reply whose row has `lastLogApply[row].seq > requestStartSeq` of the request that carried it and a `writer` other than this attempt (6.1): the reply was served before that write or after it, and the client cannot tell which, so the row is never applied as is;
   - every conversation of 2.3;
   - every held row that the composition leaves out and another subscribed scope claims (6.4);
3. for every row of the read, and every row that the composition writes, whose `lastLogApply[row].seq > byIdsStartSeq`: reads that row again with a new `byIdsStartSeq`. It never skips the row and never keeps the older answer. The other write may carry older server data than the answer, so neither may simply win. A row is read at most three times; a fourth conflict is a failure (5.4);
4. commits. For each row: returned by byIds and `scopesForEntity` (6.4) of the returned fields meets the subscribed scopes: upsert; else remove (6.2). A removal plants no `exclude`; it uses the authorized-delete ledger (6.2), so a row that comes back later through any path is accepted.

A byIds reply with `status: "unauthenticated"` is not an omission. It sets `authWait` on every entry whose commit waits on that read, writes nothing, deletes nothing and stamps nothing; the settle or range result stays in memory, and the read is sent again from the same `byIdsStartSeq` when `AUTH_RESTORED` fires (5.3).

A byIds failure keeps the settle or range result in memory and retries the read with backoff (a failure, 5.4); it never stamps.

Model: `ScopeOverlap.tla`. Configuration `scope-overlap-no-fresh-byids` applies a stale answer; `scope-overlap-no-reread` skips it instead of reading again (R is deleted on the server, S1's delete goes to byIds, S2's older range upsert lands after that request, the byIds answer that would remove R is skipped, and S2's eviction leaves the deleted row standing); `scope-overlap-no-unheld-record` drops the recording of an unheld delete: without it a settle in flight can bring back a deleted row when a sibling is evicted, and the client is caught up holding a deleted row; `scope-overlap-no-auth-byids` reads an unauthenticated answer as absence and removes a row the server still holds in a followed scope; `scope-overlap-no-range-fence` applies a stale range upsert as is (R moves from S1 to S2, S1's reply puts S1's claim back after S2 wrote, S1 is evicted, and R is lost while S2 is caught up).

### 2.5 Keyset pagination

`scopeSnapshot` never calls `.paginate()`. Each table of a scope kind has an index whose equality fields are fixed for the scope (3.2); the order inside one index value is the key (`_creationTime`, or `created_at` descending for the channel timeline), then `_id`. A call runs:

```ts
const range = (q) =>
  cursor.c === null
    ? q.eq(field, value) // page 0: no key bound
    : asc
      ? q.eq(field, value).gte(key, cursor.c)
      : q.eq(field, value).lte(key, cursor.c);
for await (const row of ctx.db
  .query(table)
  .withIndex(index, range)
  .order(asc ? "asc" : "desc")) {
  if (row[key] === cursor.c && cursor.s.includes(row._id)) continue;
  if (limitReached()) break; // 2.6, checked before the row is scanned
  scanned(row); // c and s move to this row
  if (admitted(row)) add(row);
}
```

`c` and `s` track the last row scanned, admitted or not, so a call that skips rows still moves forward. When a table ends, the call moves to `{ t: t + 1, c: null, s: [], n: 0, w }` and continues. Trace 4 reads 130 docs in pages closed by a 2,000-byte cap and gets every row once, and no page passes the cap.

### 2.6 Call limits

A call stops before scanning a row that would pass any of:

- the table's row limit for this call: docs 12, plans 25, other tables 100;
- 512 KiB of returned JSON, rows and `extra` together;
- 8 MiB of loaded documents: the sum of `JSON.stringify(doc).length` before stripping, including the reaction and author documents read for `extra`;
- 1,000 scanned documents, counting the rows that the window, access or silent check skips and the documents read for `extra`.

A single row larger than 512 KiB after stripping is returned as `{ _id, partial: true }`, and the client reads it through byIds before the commit.

## 3. Scope coverage, indexes, row shapes and reset

### 3.1 Schema and write-time stamping

- New indexes:
  - `by_home_scope` on `["home_scope"]` for `tasks`, `docs`, `plans` and `projects`;
  - `by_assignee` on `tasks` (`["assignee"]`);
  - `by_user_id` on `session_owners` (`["user_id"]`);
  - `by_channel_timeline` on `chat_messages` (`["channel_id", "timeline", "created_at"]`).
- New fields: `projects.home_scope`; `chat_messages.timeline` (true for a root or a broadcast reply: `!thread_root_id || broadcast === true`); `tasks.comment_count`.
- `makeChangeTrackedDb` (`apps/server/convex/changeLog.ts:275`) is the only writer of:
  - `home_scope` on every insert, patch and replace of `tasks`, `docs`, `plans`, `projects` and `chat_messages`, recomputed when a field it depends on changes (for chat: `channel_id`);
  - `timeline` on every insert, patch and replace of `chat_messages`, recomputed when `thread_root_id` or `broadcast` changes;
  - `updated_at`, `last_comment_at` and `comment_count` of a task, on every insert, patch and delete of a `task_comments` row.
- The build pass removes the stamping in `insertChatMessage` (`apps/server/convex/lib/chatRows.ts:13-18`) and the manual task patch in `insertTaskComment` (`apps/server/convex/lib/taskComments.ts:111`). Three more server paths write a `task_comments` row and then the task's stamps themselves; the build pass keeps their comment write and drops their patch of the task, so the interceptor writes the stamps: `taskCommentRepair.restoreSessionAuthor` (`apps/server/convex/taskCommentRepair.ts:32-34`) and `signals.ts` `tallyMove` and `foldMoveNotes` (`apps/server/convex/signals.ts:2160-2166,2210-2212`). Trace 11 shows both paths writing today.
- `recomputeWorkspaceForConversation` (`apps/server/convex/lib/access.ts:323-344`) patches `workspace` only. The interceptor derives `home_scope` from it, as it already does when a patch leaves the field out (`apps/server/convex/changeLog.ts:420`), so no second writer of `home_scope` remains.
- **`task_comments` delete.** On a delete of a `task_comments` row the interceptor recomputes the task's `last_comment_at` as the `created_at` of its newest remaining comment, or clears it when none remain; it writes `comment_count` from the remaining rows and `updated_at` as for any comment change. It does nothing for a comment whose task no longer exists. `adminDeleteTask` (`apps/server/convex/taskWebUpdate.ts:428-440`), which deletes a task and its comments in one mutation, deletes the task first and its comments after, so their deletes find no task to stamp.
- The direct `ctx.db.patch` calls on chat rows in `apps/server/convex/slackSync.ts` already go through the wrapped `ctx.db`, so the interceptor sees them.
- `TRACKED` in `apps/server/convex/functions.guard.test.ts` gains `task_comments`, `chat_messages` and `chat_reactions`.
- The build pass adds `projects` to `HOME_SCOPE_WORK_TABLES` and `DERIVED_HOME_TABLES` (at the stack tip), and adds `projects`, `chatReactions` and `chatThreadSummaries` to `ScopeScopedCollection` (web `store/scope-row-home.ts`).

### 3.2 Tables for each scope kind

The order is part of `SNAPSHOT_PROTOCOL`.

| Scope          | Tables in order                                                                                                      | Index and value                                                                                                                                 |
| -------------- | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `project:<id>` | `tasks`, `docs`, `plans`                                                                                             | `by_home_scope = project:<id>`                                                                                                                  |
| `dir:<team>`   | `projects`, `tasks`, `docs`, `plans`                                                                                 | `by_home_scope = dir:<team>`                                                                                                                    |
| `user:<id>`    | `projects`, `tasks`, `docs`, `plans` (owned); `assigned_tasks`; `conversations` (owned); `session_owners` (co-owned) | `by_user_id = id`; `tasks.by_assignee = id`; `conversations.by_user_id = id`; `session_owners.by_user_id = id`, each returning its conversation |
| `channel:<id>` | `chat_timeline`                                                                                                      | `chat_messages.by_channel_timeline`, `channel_id = id`, `timeline = true`, descending `created_at`                                              |

Row admission:

- Work rows: `authorizedFor(accessStampFor(row), caller, heldKeys)`.
- Conversations: the rule of `getInboxSessionsByIds` (the caller runs it or has a `session_owners` row; status `active` or `completed`), inside the window of 3.4.
- Channel rows: `!isSilentAgentRow(r) || isClosedAgentPlaceholder(r)`, after `canReadSyncScope` for the scope.

`conversations.by_user_id` orders by `_creationTime`, not by activity, so the 30-day window is a filter, not an index range. An index on `updated_at` cannot page the window: `updated_at` changes on churn writes that the log does not carry, so a row could move past the cursor with no log action to correct it. The scan cost is bounded per call by the scan limit, and empty calls (2.1) carry the cursor forward.

**Table to store collection.** The client applies each page to one store collection and de-duplicates by id within the attempt (`seen`), the first page winning:

| `SnapshotTable`                      | Store collection                                                                         |
| ------------------------------------ | ---------------------------------------------------------------------------------------- |
| `projects`, `tasks`, `docs`, `plans` | the same name                                                                            |
| `assigned_tasks`                     | `tasks`                                                                                  |
| `conversations`, `session_owners`    | `sessions` (the inbox row shape)                                                         |
| `chat_timeline`                      | `chatMessages`; `extra` goes to `chatReactions`, `chatAuthors` and `chatThreadSummaries` |

`user:<id>` covers exactly what `scopesForChange` fans to `user:<id>` (trace 6).

### 3.3 Row shapes

A snapshot row is exactly the row that the table's byIds query returns:

| Table           | Shape                                                                                                                              |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `tasks`         | `taskWebList.webGetByIds` built by `enrichTasks(ctx, userId, rows)`, with stored `comment_count`; no `comments`, no `change_guide` |
| `docs`          | `docs.webGetByIds`: stripped, `display_title`, author fields, `plan_short_id`, `plan_status`                                       |
| `plans`         | `plans.webGetByIds` without the `PAYLOAD_DENYLIST` fields                                                                          |
| `projects`      | `projects.webGetByIds`                                                                                                             |
| `conversations` | `inboxShelves.getInboxSessionsByIds`                                                                                               |
| `chat_messages` | `chat.messagesByIds` (4.4)                                                                                                         |

Enrichment reads are batched once per call.

### 3.4 Windows

- **Conversations.** Page 0 fixes `w = now - 30 days`. The `conversations` and `session_owners` tables keep only conversations whose stamp (max of `updated_at`, `_creationTime`, `inbox_stashed_at`, `inbox_dismissed_at`) is at least `w`; `windowFloor` is `w`. The prune covers only held conversations whose local stamp is at least `w`; older ones are left to `admitUnheldSessions` (`apps/web/store/cacheRetention.ts:84-101`).
- **Channel timeline.** `chat_timeline` returns the newest 500 admitted timeline rows by `created_at`; `n` counts them across calls. The last call's `windowFloor` is the `created_at` of the oldest returned row, or `null` when the channel has fewer. A `replyAsAnchor` row is in the window, because the index orders by `created_at`.
- **Channel prune.** The settle prune covers only held timeline rows of the channel with `created_at` at least `windowFloor`, and the reactions and thread summaries of the messages it prunes. It never touches non-broadcast thread replies, whose home is the thread's own read (`chat.getThread`).
- **Scrollback.** A `chat.listMessages` page below the window replaces the held timeline rows of that channel whose `created_at` is inside the page's range. It never removes a non-broadcast thread reply. Log actions apply to every held row of the channel, inside or outside the window.

### 3.5 Reset, not backfill

There is no backfill. The server data of the Swarm deployments is reset before the build ships. On the client, a cache at another version is never read. The rule, in a form that the SQLite cache spec (#381, `sqlite-client-cache.md`) adopts: **when the stored cache version differs from the code's version, the cache keeps only the dispatch outbox and the owner record, and clears everything else before the first read.**

- **Dexie** (`apps/web/store/persistence/db.ts`): the new `this.version(N)` gets `.upgrade(tx => ...)`, which clears every collection table and every `db.meta` key except the owner keys (`cacheOwner`), and keeps `dispatchOutbox`.
- **SQLite**: #381 owns the lifecycle of a SQLite file, and this spec has no reset rule of its own for it. A new `VERSION` is a new `schemaVersion` in the file's epoch `(schemaVersion, accountEpoch, generation, principal)` (#381 section 1). A window never changes a file whose `PRAGMA user_version` differs in place: it rotates to a fresh file of the new version (M4), and an older-schema window never attaches to, follows or overwrites a newer one (M13, `NoSchemaRollback`); it goes to `memoryOnly(schemaNewer)`. The old file keeps nothing, because the outbox and the pending entries live in IndexedDB `codecast-durable-v1`, not in the file. `openSchema` keeps refusing a mismatch.
- **Native** (`apps/web/store/idb-cache.native.ts`): a stored key `cacheSchemaVersion`; at boot, a different value removes every cache key except the outbox and owner keys, then writes the new value.

## 4. Channel scopes on the change log

### 4.1 Channel workspace keys and access

A channel's `workspace` is `public` (community), `team:<teamId>` (public and agent channels), or `restricted:<teamId>:<channelId>` (private and DM channels). `chat.ts:1580,1934` write the restricted form, and the test fixtures that seed `restricted:<id>` move to the three-part key.

One function decides channel access: `canReadChannel(ctx, userId, hasTeam, channel)` in `apps/server/convex/chatAccess.ts`, where `hasTeam(teamId)` answers team membership:

- `canReadSyncScope` passes `(t) => heldKeys.has("team:" + t)`;
- `canAccessChannel` passes `(t) => isTeamMember(ctx, userId, t)`, one indexed lookup for that team, never `heldKeysFor`.

| Key                  | Admitted when                                                                                                                                                                                   |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `public`             | `kind === "community"` and the caller is signed in                                                                                                                                              |
| `team:<T>`           | `kind` is `public`, `agents` or undefined; `hasTeam(T)`; `teamHasFeature(T, "chat")`                                                                                                            |
| `restricted:<T>:<C>` | `C === String(channel._id)`; `kind` is `private` or `dm`; `hasTeam(T)`; `teamHasFeature(T, "chat")`; and a `chat_channel_members` row, or `kind === "dm"` and `hostsAnchorIn`, or `runsAgentIn` |
| anything else        | never                                                                                                                                                                                           |

The reads of `team_id` at `apps/server/convex/lib/interestScopes.ts:69` and `apps/server/convex/chatAccess.ts:95,98` are replaced by this function.

### 4.2 Stamps and projection of channel entities

- Tracked channel entities are `chat_messages` and `chat_reactions`. `scopesForChange` returns only `channel:<channelId>` for both.
- The stamp is `{ access_owner: <author>, access_key: "channel:<channelId>" }`.
- `projectAction` skips `authorizedFor` for an entity type in `CHANNEL_ENTITIES` and returns the row with its cargo, because `getRange` and `scopeSettle` already passed `canReadSyncScope` for the scope.

### 4.3 What each chat write emits

A message is admitted when `!isSilentAgentRow(r) || isClosedAgentPlaceholder(r)`. The interceptor compares the row before and after each write:

| Before → after                                             | Action in `channel:<id>`                                            |
| ---------------------------------------------------------- | ------------------------------------------------------------------- |
| not admitted → not admitted                                | none                                                                |
| not admitted → admitted                                    | `upsert` with full cargo                                            |
| admitted → admitted                                        | `upsert` with the changed fields (a tombstone carries `deleted_at`) |
| admitted → not admitted, or hard delete of an admitted row | `delete`                                                            |

- Each message action of a thread reply (`thread_root_id` set, broadcast or not) carries `parent_id = thread_root_id`. Before the commit, the byIds read of 2.4 adds the parent of every thread-reply action, held or not, to its `chat.messagesByIds` call, and the answer replaces `chatThreadSummaries[parent_id]` with the answer's entry, or deletes it when the answer carries none (4.4): the reply is what changed the root's summary, and only a read after the reply lands shows it. Only an unheld non-broadcast reply skips insertion into `chatMessages`: a thread's non-broadcast replies belong to the thread's own read (`chat.getThread`, 3.4), and a scope that accumulated them would hold partial threads without bound. A held reply, and a broadcast reply held or not, applies like any row of `chatMessages`.
- Reaction insert, patch and delete emit `upsert`, `upsert` and `delete` of the `chat_reactions` row, with `parent_id = message_id`.
- `sync_actions` and `sync_outbox` get an optional `parent_id` field, kept on a `delete` and projected with it.
- A message write costs one outbox slot write and one scheduled drain in its transaction, then one head patch, one action write and one slot patch in the drain. Reactions and replies never patch a shared slot.
- A channel head bump wakes the `getHeads` query of its chunk (at most 16 scopes); this replaces the live `chat.listMessages` subscription of a followed channel.

### 4.4 `chat.messagesByIds` and `chat.reactionsByIds`

```ts
chat.messagesByIds({ ids: Id<"chat_messages">[] /* at most 100 */ }) => {
  status: "ok";
  messages: ChatMessageRow[];     // admitted; tombstones and closed placeholders included
  reactions: ChatReactionRow[];   // every reaction of the returned messages
  authors: { _id, name, is_bot }[];
  threads: ChatThreadSummaryRow[];// for the roots among the ids, with channel_id
  missing: Id<"chat_messages">[];
}

chat.reactionsByIds({ ids: Id<"chat_reactions">[] /* at most 100 */ }) => {
  status: "ok";
  reactions: ChatReactionRow[];
  missing: Id<"chat_reactions">[];
}
```

- Access for both: `canReadChannel` for each distinct channel of the rows read, once per channel; a row whose channel the caller may not read is in `missing`.
- Both answer `{ status: "unauthenticated" }` when there is no user, as every byIds query does (2.1), never an empty list.
- The client replaces the held `chatReactions` rows whose `message_id` is among the returned messages with the returned set.
- A reaction `delete` removes the reaction by id. Its `parent_id` names the message whose reaction set changed.
- `threads` carries an entry only for a root that is not deleted and has a live reply (`threadSummariesFor`, `apps/server/convex/chat.ts:1030-1047`). For each root among the requested ids that has no entry in `threads`, the client deletes `chatThreadSummaries[rootId]`: a reply badge must not outlive the last reply.
- Removals use the authorized-delete ledger (6.2), never an exclude.
- `chatThreadSummaries` rows carry `channel_id`. The build pass registers `chatThreadSummaries` in `clientSyncRegistry.chat.ts`, persisted like `chatReactions`, classified `shared` for replication, with scope `entity`. Channel revoke and evict purge it with the channel's messages and reactions.

## 5. Client scope machine

### 5.1 Entry for each scope

`scopeMachine[scope]`, the one home of every scope fact:

| Field                       | Meaning                                                                                                                              |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `state`                     | one of 5.2                                                                                                                           |
| `teamId`                    | the team of a `dir:`, `project:` or `channel:` scope, from its key or from the candidate that subscribed it; kept through revocation |
| `attempt`                   | `"<epoch>.<counter>"`; a new one for every `refilling`, `backfilling` and restart                                                    |
| `v`                         | `SNAPSHOT_PROTOCOL` of the attempt                                                                                                   |
| `anchor`                    | `snapshotPosition` of page 0                                                                                                         |
| `page`                      | next `SnapshotCursor`, or the next settle `from`                                                                                     |
| `latestHead`, `latestFloor` | the newest pushed `[position, floor]`, kept in every state                                                                           |
| `authWait`                  | true while a request is parked on `unauthenticated`                                                                                  |
| `fails`                     | consecutive failures                                                                                                                 |
| `retryAt`                   | earliest time of the next request                                                                                                    |
| `tombstoned`                | true while the scope is revoked                                                                                                      |
| `denyUntil`                 | end of the deny window: 5 minutes after a revocation                                                                                 |

- `scopeRevocations` and `scopeSubscriptions.denied` are selectors over `scopeMachine`, never stored.
- `scopeMachine` replicates to followers (classification `shared`).
- Tombstones are persisted in the `scopeTombstones` meta record (6.2), written in the transaction that sets or clears `tombstoned`. The record keeps, per scope, `{ denyUntil, teamId }`: `HYDRATED_FROM_DISK` restores `denyUntil`, and `SCOPE_ADDED(team T)` still matches `teamId` after a reload. `CLEAR_DENIAL` persists the cleared `denyUntil` in the same record.
- Memory only: `seen` (6.4), the settle actions of the attempt, `requestStartSeq` and `byIdsStartSeq` (6.1) and `windowFloor` (3.4), which is a field of the entry and is never persisted; a refill fixes a new one.
- `counter` resets only with `epoch` at sign-out; attempts are never compared across windows.
- The cursor is `syncMeta["synclog:v1:<scope>"]` in memory and its own meta record on disk (6.2).

### 5.2 States

`not_subscribed`, `subscribing`, `backfilling`, `refilling`, `settling`, `live`, `breaker`, `evicted`, `revoked`.

### 5.3 State-by-event table

- **Stale** means the reply's `attempt` is not the entry's, or the window lost the host role since the request. A stale reply is dropped with no other effect.
- **Restart** means: new attempt, `page` = first cursor, empty `seen`, `fails = 0`, `authWait = false`, state `refilling`, request page 0.
- Every `ok` reply sets `fails = 0`.
- **Active** means `subscribing`, `backfilling`, `refilling`, `settling`, `live` and `breaker`.
- Every `HEAD(a=1)` first sets `latestHead` and `latestFloor`.

| State                                          | Event                                                  | Guard                                             | Next                         | Effects                                                                                                                                                                                                                                                                                            |
| ---------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `not_subscribed`                               | `SUBSCRIBE`                                            | candidate, not denied                             | `subscribing`                | add to `active` and a chunk; record `teamId`                                                                                                                                                                                                                                                       |
| `refilling`, `settling`, `live`, `backfilling` | `HEAD(a=1)`                                            | `v` differs from the entry's                      | `refilling`                  | Restart with the new `v`: a cursor of another protocol is not comparable to the heads. `breaker` takes the new `v` at its cooldown; `subscribing` records it at its first head                                                                                                                     |
| `refilling`, `settling`                        | `HEAD(a=1)`                                            | `v` unchanged                                     | unchanged                    | nothing else                                                                                                                                                                                                                                                                                       |
| `subscribing`                                  | `HEAD(a=1)`                                            | cursor null (any floor), `position > 0`           | `refilling`                  | Restart: a windowed `scopeSnapshot`, never `getRange` from 0                                                                                                                                                                                                                                       |
| `subscribing`                                  | `HEAD(a=1)`                                            | cursor null, `position = 0`                       | `live`                       | stamp cursor 0 and `syncLogScopeStamps`                                                                                                                                                                                                                                                            |
| `subscribing`                                  | `HEAD(a=1)`                                            | cursor set, `floor > cursor`                      | `refilling`                  | Restart                                                                                                                                                                                                                                                                                            |
| `subscribing`                                  | `HEAD(a=1)`                                            | cursor set, `floor <= cursor < position`          | `backfilling`                | new attempt; `getRange(from cursor)`                                                                                                                                                                                                                                                               |
| `subscribing`                                  | `HEAD(a=1)`                                            | cursor set, `position <= cursor`                  | `live`                       | none                                                                                                                                                                                                                                                                                               |
| `live`                                         | `HEAD(a=1)`                                            | `floor > cursor`                                  | `refilling`                  | Restart                                                                                                                                                                                                                                                                                            |
| `live`                                         | `HEAD(a=1)`                                            | `floor <= cursor < position`                      | `backfilling`                | new attempt; `getRange(from cursor)`                                                                                                                                                                                                                                                               |
| `live`                                         | `HEAD(a=1)`                                            | `position <= cursor`                              | `live`                       | none; the same entry object                                                                                                                                                                                                                                                                        |
| `backfilling`                                  | `HEAD(a=1)`                                            | `floor > cursor`                                  | `refilling`                  | Restart                                                                                                                                                                                                                                                                                            |
| `backfilling`                                  | `HEAD(a=1)`                                            | `floor <= cursor`                                 | `backfilling`                | nothing else; the read in flight continues                                                                                                                                                                                                                                                         |
| `breaker`                                      | `HEAD(a=1)`                                            | any                                               | `breaker`                    | nothing else                                                                                                                                                                                                                                                                                       |
| `backfilling`                                  | `RANGE(ok)`                                            | not stale, `from = cursor`                        | `backfilling` or `live`      | byIds read (2.4), then one commit: apply, stamp `cursor = nextFrom`. If `hasMore`, or `latestHead > nextFrom` and `nextFrom > from`: request `getRange(from nextFrom)` at once. If `latestHead > nextFrom` and `nextFrom = from`: a failure (5.4). Else `live` and stamp `syncLogScopeStamps`      |
| `backfilling`                                  | `RANGE(resync)`                                        |                                                   | `refilling`                  | Restart                                                                                                                                                                                                                                                                                            |
| `backfilling`                                  | `RANGE(authorized: false)`                             |                                                   | `revoked`                    | Revoke                                                                                                                                                                                                                                                                                             |
| `refilling`                                    | `PAGE(ok)`                                             | not stale, `next` not null                        | `refilling`                  | apply the pages (6.1, 6.4), record `anchor`, `v` and `windowFloor`, advance `page`, request the next call; no prune, no stamp                                                                                                                                                                      |
| `refilling`                                    | `PAGE(ok, done)`                                       | not stale                                         | `settling`                   | as above; `page = anchor`; request `scopeSettle`                                                                                                                                                                                                                                                   |
| `refilling`                                    | `PAGE(restart)`                                        |                                                   | `refilling`                  | Restart with the reply's `v`                                                                                                                                                                                                                                                                       |
| `refilling`                                    | `PAGE(revoked)`                                        |                                                   | `revoked`                    | Revoke                                                                                                                                                                                                                                                                                             |
| `settling`                                     | `SETTLE(ok, last: false)`                              | not stale                                         | `settling`                   | keep the actions in memory; `page = nextFrom`; request the next call                                                                                                                                                                                                                               |
| `settling`                                     | `SETTLE(ok, last: true)`                               | not stale                                         | `backfilling` or `live`      | byIds read (2.4), then one commit: composition, prune (6.2 to 6.4), stamp `cursor = head`. `backfilling` (and request `getRange(from head)`) when `latestHead > head`; else `live` and stamp `syncLogScopeStamps`                                                                                  |
| `settling`                                     | `SETTLE(resync)` or `SETTLE(restart)`                  |                                                   | `refilling`                  | Restart                                                                                                                                                                                                                                                                                            |
| `settling`                                     | `SETTLE(revoked)`                                      |                                                   | `revoked`                    | Revoke                                                                                                                                                                                                                                                                                             |
| `backfilling`, `refilling`, `settling`         | `RANGE`, `PAGE`, `SETTLE` or byIds `(unauthenticated)` | not stale                                         | unchanged                    | not a failure; set `authWait`; the settle or range result stays in memory; send nothing until `AUTH_RESTORED`                                                                                                                                                                                      |
| `backfilling`, `refilling`, `settling`         | failure (5.4)                                          | `fails + 1 < 5`                                   | unchanged                    | `fails + 1`, `retryAt = now + backoff`; retry the same request (`settling` retries from `page`)                                                                                                                                                                                                    |
| `backfilling`, `refilling`, `settling`         | failure (5.4)                                          | `fails + 1 = 5`                                   | `breaker`                    | keep the cursor; drop the attempt; clear `authWait`                                                                                                                                                                                                                                                |
| `breaker`                                      | `COOLDOWN_ELAPSED`                                     | 5 minutes, network back, or page visible          | `refilling` or `backfilling` | `refilling` (Restart) when the cursor is null or `latestFloor > cursor`; else `backfilling` from the cursor with a new attempt, so a reply of the attempt that opened the breaker is stale. Then `fails = 4` (half open)                                                                           |
| any                                            | `HEADS(a=0)`, loading, or error                        |                                                   | unchanged                    | no sweep, revoke or stamp                                                                                                                                                                                                                                                                          |
| active                                         | `MISSING_IN_SWEEP`                                     | chunk `a=1`; `h[i] === null`                      | `revoked`                    | Revoke                                                                                                                                                                                                                                                                                             |
| active                                         | `SCOPE_REMOVED(team T)`                                | `teamId === T`                                    | `revoked`                    | Revoke                                                                                                                                                                                                                                                                                             |
| any                                            | `SCOPE_ADDED(team T)`                                  |                                                   | (row below)                  | send `CLEAR_DENIAL` to every entry with `teamId === T`; recompute candidates                                                                                                                                                                                                                       |
| `revoked`                                      | `CLEAR_DENIAL`                                         |                                                   | `not_subscribed`             | clear `denyUntil`; `tombstoned` stays until an authorized head                                                                                                                                                                                                                                     |
| other states                                   | `CLEAR_DENIAL`                                         |                                                   | unchanged                    | clear `denyUntil`                                                                                                                                                                                                                                                                                  |
| active                                         | `EVICT`                                                | not a candidate after the grace window, or budget | `evicted`                    | drop the attempt; Evict                                                                                                                                                                                                                                                                            |
| `evicted`                                      | `SUBSCRIBE`                                            | candidate                                         | `subscribing`                | as `not_subscribed`                                                                                                                                                                                                                                                                                |
| `revoked`                                      | `SUBSCRIBE`                                            | `denyUntil` passed                                | `subscribing`                | `tombstoned` stays until an authorized head                                                                                                                                                                                                                                                        |
| `subscribing`                                  | `HEAD(a=1)` with `tombstoned`                          | `h[i] !== null`                                   | as the `subscribing` rows    | first clear `tombstoned` and persist the clearing in `scopeTombstones`                                                                                                                                                                                                                             |
| `revoked`                                      | `LATE_COMMIT`                                          | `tombstoned`                                      | `revoked`                    | the commit gate drops the write                                                                                                                                                                                                                                                                    |
| any                                            | `DEMOTED`                                              | the window lost the host role                     | see effects                  | drop every attempt, `seen`, pending request and `authWait`; the entries now follow the host's replicated `scopeMachine`. A solo window without the lock also drops its in-memory scope rows (5.5)                                                                                                  |
| active                                         | `PROMOTED`                                             | the window became the elected host                | `subscribing`                | clear `authWait`; then the promotion steps of 6.5, which resolve before the event is sent; the next `HEAD(a=1)` decides. `evicted`, `revoked` and `not_subscribed` entries do not change: a candidate that is not yet subscribed stays `not_subscribed` until the next reconcile sends `SUBSCRIBE` |
| any                                            | `HYDRATED_FROM_DISK`                                   | boot                                              | see effects                  | tombstoned entries stay `revoked` with their `denyUntil`; other persisted scopes go to `not_subscribed` with their cursor, and `SUBSCRIBE` follows for candidates; attempts are never restored                                                                                                     |
| any                                            | `LEGACY_TEAM_CURSOR_FOUND`                             | `synclog:v1:team:<id>`                            | unchanged                    | delete the key                                                                                                                                                                                                                                                                                     |
| any                                            | `SIGN_OUT` or account switch                           |                                                   | `not_subscribed`             | epoch + 1, counter 0; clear every entry, cursor, row, deferral and mark                                                                                                                                                                                                                            |

- **`AUTH_RESTORED` is level-triggered.** Whenever `authWait` is set on an entry and the window is authenticated (`isAuthenticated` is true and the latest heads reply had `a = 1`) and the page is visible, the entry's request is reissued from the same `page`, cursor or `byIdsStartSeq`, and `authWait` is cleared. The check runs on every heads push, on every auth change, on every visibility change, and whenever a reply sets `authWait`. No edge is required: a token refresh can turn one reply unauthenticated while `isAuthenticated` stays true and the heads already say `a = 1`, so no later `a = 0 → 1` edge ever comes. The reissue is a resend of the parked request, not a retry: it never waits for `retryAt`, so a reissue that a reply starts while the auth condition already holds goes out at once instead of behind a backoff timer. An edge transition (the heads returning to `a = 1`, sign-in, the page becoming visible) reissues at once too. `Restart`, Revoke, Evict, `DEMOTED`, `PROMOTED`, the breaker and `SIGN_OUT` clear `authWait`, so an entry that dropped its request never reissues one.
- **Revoke**:
  - purge the scope's parent and detail rows, its `chatReactions` and `chatThreadSummaries`, open details and protected rows included, except rows that another subscribed scope claims (6.4; a departed team member keeps the rows they own or are assigned, which their `user:` scope serves);
  - set `tombstoned`; clear the cursor, `syncLogScopeStamps` and `authWait`; remove the scope from `active` and its chunk; set `denyUntil`;
  - persist the tombstone; publish `scopeRemoval` with `reason: "revoked"` (6.5).
- **Evict**:
  - remove the clean rows of the scope that no other subscribed scope claims (6.4);
  - defer the protected rows and the rows held by an open page (6.3, 7);
  - clear the cursor, `syncLogScopeStamps` and `authWait`; persist; publish `scopeRemoval` with `reason: "evicted"`.

Eviction and revocation never touch `lastLogApply` (6.1).

### 5.4 Failures, backoff and the breaker

A failure is a thrown query error, a timeout (30 s), a byIds failure, a fourth byIds conflict, `busy`, or a range read without progress. `unauthenticated` is not a failure. Backoff: 1, 2, 4, 8, 16 s with 20% jitter. The fifth consecutive failure opens the breaker. The backoff gates only the retry of a failed request: a failure sets `retryAt = now + backoff(fails + 1)`, and any `ok` reply resets `fails`, so the next failure backs off from 1 s again even after a long run of them. A reissue under `AUTH_RESTORED` (5.3) is not a retry and reads no timer.

### 5.5 Roles

- Scope machines that persist run only on the elected host (`holdsLock === true`), as shared detail writes already do (`canWriteSharedDocDetails`).
- A solo window without the lock (a palette or people window alone, or any window inside the 8 s solo fallback) runs scope machines in memory only. It writes nothing to disk, publishes nothing, and on `DEMOTED` drops its scope state and its in-memory scope rows. There is no commit lock and no comparison of attempts across windows.

## 6. Removal, persistence, replication and protection

### 6.1 Writes from different scopes

- `logApplySeq` is a window counter. `lastLogApply: Map<rowKey, { seq, writer }>` is memory only: at most 10,000 entries, the least recently written dropped first, cleared at sign-out. `writer` is the scope key of the log action or the attempt that wrote the row.
- The counter grows, and `lastLogApply[row]` records it with its `writer`, on:
  - every applied log action for the row id, a `delete` of a row that the window does not hold included;
  - every commit of server data for the row (snapshot page, settle, range, byIds result).
- Eviction, revocation, a solo window's drop and a page close are local drops of server data that the window had. They are not newer server truth, so they never advance `lastLogApply`.
- Every request of an attempt records `requestStartSeq` when it is sent: a page, a settle and every `getRange`, a range of full-cargo upserts only included. A settle of several pages records one per call, and an action is checked against the `requestStartSeq` of the call that returned it (`ScopeOverlap.tla` runs one settle page). The byIds read keeps its own `byIdsStartSeq`, recorded when the byIds request is sent and refreshed when `AUTH_RESTORED` reissues it (2.4); a row that comes from byIds is checked against `byIdsStartSeq`, never against the request's.
- A snapshot page upsert of a row with `lastLogApply[row].seq > requestStartSeq` and a `writer` other than the attempt is not applied; the row goes into the byIds read of the settle (2.4) instead. A row that the attempt's own pages wrote never conflicts with its settle commit, because its `writer` is the attempt.
- A full-cargo upsert of a range reply with `lastLogApply[row].seq > requestStartSeq` and a `writer` other than the attempt is not applied as is either; it goes into the byIds read (2.4). It is not skipped: the reply may have been served after that write and carry the newer data, and a skip would leave the older scope claim in place until an eviction lost the row.
- A dropped `lastLogApply` entry counts as 0. That can only cause a missed re-read of an older write; the next log action for the row corrects it.

Model: `ScopeOverlap.tla`. The model found four parts of this rule: an answer must be read again, not skipped; a delete of a row the window does not hold must still record (`scope-overlap-no-unheld-record`), or an older answer brings the row back; and a range reply that another scope's write made older goes through byIds, never applied as is.

### 6.2 Persistence

Every removal by a scope (a prune, a log or settle delete, a byIds omission, an eviction, a revocation) is authoritative on disk.

- **Delete ledger.** `apps/web/store/idb-collection-diff.ts` gets `noteAuthorizedDeletes(key, ids)` and `authorizedDeletes: Map<string, Set<string>>`. `deleteAllowed` also returns true for an id in it, and the writer clears the ids after their write commits. It never touches `landedSnapshots` or `snapshotDrops`, and it plants no `pending` exclude. Each engine reads it:
  - Dexie: `collection-writer.ts`, through `durableDeletes` and `diffPatchedRows`;
  - SQLite: `sqlite/collections.ts:167-182`. The removal is a patched id, so the patched-id loop sees it without `hasSnapshotDrops`, and `afterCommit` clears it;
  - Native: `idb-cache.native.ts:254-281`.
- **Scope commits.** A scope commit is a `sync()` action run inside `withScopeCommit(scope, cursor, fn)`, a dynamic scope like `withCacheEvictions`. `writePatchesToIDB`, called as the middleware's `idbWriteFn`, sees the marker and writes that commit's patches through `writeScopeCommit`, and not through the normal path. Each patch is therefore written once.
- **Records.** Scope state is kept out of the `syncMeta` blob, so `holdLivenessSyncMeta` and `flushLivenessWrites` can never write an older scope cursor:

| Record            | Dexie (`db.meta` key)   | SQLite (`meta` table key) | Native (storage key)         |
| ----------------- | ----------------------- | ------------------------- | ---------------------------- |
| scope cursor      | `synclog:v1:<scope>`    | `synclog:v1:<scope>`      | `meta:synclog:v1:<scope>`    |
| tombstones        | `scopeTombstones`       | `scopeTombstones`         | `meta:scopeTombstones`       |
| deferred removals | `scopeDeferredRemovals` | `scopeDeferredRemovals`   | `meta:scopeDeferredRemovals` |

Hydration reads these records and the `syncMeta` blob (whose writers leave out every `synclog:v1:*` key) and merges them.

- **One transaction.**
  - Dexie: `writeScopeCommit` opens one `rw` transaction over the affected tables, `db.meta` and `db.dispatchOutbox`. Inside it, the delete re-check reads `db.dispatchOutbox` and keeps (with a deferral) every row that an outbox entry protects. Then it writes the rows, the scope records and the deletes. It merges the commit's `scopeDeferredRemovals` into the record it finds on disk and never replaces it: a deferral that only the disk holds, from an earlier commit's re-check, survives. It keeps every row the re-check preserved in `lastPersisted`, so a later flush cannot write an older copy back. It reports each protection that only the re-check saw back into host memory, as a deferral on that row, so the retire that releases it also removes it. After the transaction, it re-checks the rows it kept or deferred against the protection set as it stands after the commit and runs `applyDeferredRemovals` for any whose protection has already retired (6.3): a protection that retired while the commit ran must not leave a stranded deferral behind. It removes the written and deleted ids from the liveness lane's held rows (`livenessRows`) and updates `lastPersisted` in the same step, so a later liveness flush cannot write an older copy back.
  - SQLite: the outbox is not in the SQLite file; it is in IndexedDB `codecast-durable-v1` (#381). The commit reads the protection set in IndexedDB first, then runs one `transact` call over the tables and the `meta` record, keeping every protected row with a deferral; after the transaction it reads the outbox once more and writes back any row that a later enqueue protects (6.3). Step 3 also re-checks the rows the transaction kept or deferred against the protection set as it stands after the commit, and runs `applyDeferredRemovals` for any whose protection has already retired, exactly as Dexie does. It merges `scopeDeferredRemovals` and reports the protections back as Dexie does. SQLite has no `lastPersisted`; what keeps an older copy from coming back is the tee hold: the commit holds `host.tee` from its entry into `writeScopeCommit` until step 3 resolves (6.5), so no write in the window can tee during the commit, a flush that starts after step 3 reads the store, which the commit has already updated, and a flush the worker committed before the transaction opened wrote copies that the commit then overwrites in the same file.
  - Native: a single-window cache with no transactions. It reads the outbox, writes the rows and their deletes, and writes the cursor record only after those writes resolve, so a crash leaves the cursor behind its rows, which the log repairs.
- **One writer.** Only the elected host writes these (5.5).
- **The SQLite generation.** A scope cursor (`synclog:v1:<scope>`), `scopeTombstones` and `scopeDeferredRemovals` are written into the SQLite file only while `cursorFile === activeEpochId` (#381 M12): they pass the same gate as the `syncMeta` blob, and a flush that may not write the blob may not write them. On a generation rotation (#381 M16: a `workerCrash`, a failed or dropped flush, or a sibling's higher generation), `cursorFile ← null` and every scope cursor in the new file counts as unbacked. Each subscribed scope then restarts (5.3) and refills through its snapshot: its settle commit writes the scope's rows and its cursor into the new file in one transaction, and #381 M12's full write backs the shared collections beside them. The tombstones and deferrals still in memory are written by that first commit, merged into the records it finds on disk and never replacing them. Until a scope's refill commits, no window serves that scope from the new file: hydration and promotion read the records from disk (6.5, step 2), find none, and the scope boots unsubscribed. Dexie has no file generation, so the gate binds SQLite only; the native cache writes its rows before the cursor record (above), and a version reset clears it wholesale (3.5).

Model: `ScopeReplica.tla`, configurations `scope-replica-no-persist-prune`, `scope-replica-no-disk-outbox-check`, `scope-replica-no-sqlite-restore`, `scope-replica-no-post-commit-recheck` and `scope-replica-no-rotation-refill`.

### 6.3 Protections, the shared outbox and deferred removals

A row is protected when any of these holds:

- a `pending` lock (`field` or `include`) on `key:id` or its detail key, on this window;
- an unretired entry of the shared outbox protects the row or its detail, or `_isOutboxProtectionReady()` is false;
- `isProtectedChatState(row)`, which checks only `row._failedAt` and `row._failReason`. `sync_local_only` is a permanent server flag and protects nothing; the build pass removes it from that check;
- the id is a stub id (`temp_`, `team-stub-`, `chatstub-`, `projstub-`);
- `holdsUnsentComment(taskComments[id])`.

**The outbox protocol.** The outbox table is shared by every window of the origin and account:

- `apps/web/store/persistence/outbox.ts` opens a dedicated channel, `codecast-outbox-v1:<principalId>`.
- `enqueueDispatch` posts `{ type: "outboxEnqueued", id, rowKeys }` after its put resolves. `rowKeys` are the store row keys that the entry's action protects, computed by the same function the engine uses for `activeOutboxRowsById`.
- `removeDispatch` posts `{ type: "outboxRetired", id }` after its delete resolves.
- `platform/packages/engine/src/middleware.ts` (stack tip) keeps `activeOutboxRowsById` (`:1078`), filled by `trackOutboxRows` (`:1100-1110`) from `extractOutboxRowKeys` (`:1111-1131`). It tracks peer entries by `id` next to its own: `_trackOutboxEntry(id, rowKeys)` and `_untrackOutboxEntry(id)`. A retire untracks by `id` (`retireOutboxEntry`, `:1278-1300`), so two entries that touch one row are counted apart. `_protectedOutboxRows()` (`:2631-2639`) is the memory set, and `_isOutboxProtectionReady()` (`:2641-2645`) says whether the boot seed settled. These changes follow the vendored-package steps in `CLAUDE.md`.
- Each window reconciles `activeOutboxRowsById` against `loadOutbox()` when it becomes visible and when it is promoted (`_reconcileOutbox(entries)`), which repairs a missed message.
- **Dexie.** The disk delete re-checks the outbox inside its transaction (6.2). That closes the race between an enqueue and its message: memory may briefly miss a peer's protection, but the disk never deletes a protected row.
- **SQLite.** The outbox is in IndexedDB and the rows are in SQLite, so a SQLite transaction cannot re-read it. A SQLite scope commit runs in three steps:
  1. read the protection set: `loadOutbox()` from IndexedDB, united with `_protectedOutboxRows()`;
  2. run one transaction over the tables and the `meta` record: each removal the set does not protect is deleted, and each protected one keeps its row with a deferral;
  3. after the transaction, read the outbox once more. A row that step 2 deleted and this read finds protected is written back, to disk and to the store with a deferral, from the copy of it the commit kept in memory until this step resolved. The `outboxEnqueued` broadcast does the same: `_trackOutboxEntry` records the protection and re-adds the deferral.

  No enqueue slips through: a follower's `mut` carries the whole row and goes out in the task that creates its outbox put, and the broadcast follows the put. IndexedDB runs a put before any read created after it, so an entry created before step 1 is seen by step 1, one created before step 3 is seen by step 3, and one created after step 3 reaches the host as a follower's write after the transaction, when the host applies the `mut` and persists the row with a deferral (below). A reload between the transaction and the write-back sees the row gone until the host's next snapshot; the outbox entry is durable, so the write itself is never lost.

**Deferred removals.** A removal that hits a protected row, or a row held by an open page (7), is deferred:

- **Storage.** `deferredRemovals: Map<rowKey, { scope, reason, cursor }>` is a per-window slice classified `local`, persisted by the host in the `scopeDeferredRemovals` record. It is never a field on the row.
- **Release.** A new engine hook `_setProtectionReleased(callback)` calls back with the row keys whose protection may have cleared. It fires:
  - after `releaseRefusedLocks` (`middleware.ts:1383-1438`, stack tip) and `applyReceiptRejection` (`:1447-1492`);
  - in `retireOutboxEntry` (`:1278-1300`), after `await outboxRemoveFn(id)` resolves;
  - on `_untrackOutboxEntry` (a peer's retire);
  - when the store removes a `pending` lock;
  - after `_reconcileOutbox`.

  The callback runs `applyDeferredRemovals(keys)`: a deferred row with no remaining protection and no open page is removed, persisted (6.2) and published (6.5).

- **Sweep.** `_setProtectionReady(callback)` fires when `_isOutboxProtectionReady()` turns true and runs `applyDeferredRemovals` over every deferral.
- **Cancel.** An upsert of a deferred row clears its deferral.
- **The mid-commit retire.** A protection that retires while a scope commit is running never leaves a stranded deferral: the commit re-checks the rows it kept or deferred against the protection set after its transaction and runs `applyDeferredRemovals` for any whose protection has already retired (6.2, Dexie and SQLite step 3 alike).
- **Persistence of a follower's write.** A follower's write reaches the disk when the host applies the follower's `mut` and persists it, as today. A row the host no longer holds is persisted with a deferral.

Model: `ScopeReplica.tla`: `knows` is a window's view of the shared outbox, `EnqueueSeen` the enqueue message, `DiskProt` the in-transaction re-check, `CommitStart` and `CommitWrite` the SQLite commit around its outbox read, `Ack` the retire, and `Reload` and `FollowerReload` reseed from the outbox. Configurations: `scope-replica-no-dirty-protect`, `scope-replica-no-follower-protect`, `scope-replica-no-disk-outbox-check` (a follower's unsent row is deleted from disk, and the follower loses it on reload), `scope-replica-no-sqlite-restore` (a follower enqueues after a SQLite commit's read and before its transaction, the commit deletes the row, and the follower loses it on reload) and `scope-replica-no-post-commit-recheck` (a SQLite commit keeps a row under a protection its read saw, the entry retires before the write, and without the re-check the deferral strands with no protection and no open detail).

### 6.4 Rows that two scopes claim

`@codecast/sync-scopes`, a new library, exports one pure function and two helpers:

```ts
scopesForEntity({ entityType, ownerId, workspace, homeScope, projectId, channelId, grants })
  => string[]
derivedHomeScope({ workspace, projectId, ownerId }) => string
isUserGrant(value) => boolean
```

- The home scope is `homeScope`, else `derivedHomeScope(...)`.
- `grants` are explicit readers: a task's user assignee; a conversation's session owners.
- **Server adapter.** `scopesForChange` in `apps/server/convex/syncLog.ts` builds the input from the change scope and the access stamp (`grants` from `session_owners` and the assignee).
- **Client adapter.** It maps a store collection to `entityType` (`sessions` → `conversations`, `chatMessages` → `chat_messages`, and so on), and sets `grants` to `[viewerId]` when a conversation row has `owned_by_me`. A row whose cargo had a redundant `home_scope` stripped gets it back through `derivedHomeScope`.

The rules:

- **Settle prune.** A held row that the composition of `S` lacks, and that `scopesForEntity` puts in another subscribed scope, goes into the byIds read of 2.4.
- **Log delete.** Every `delete` from `getRange` or `scopeSettle` goes through the same byIds read and rule; it never removes a row directly.
- **Eviction and revocation.** Skip a row that `scopesForEntity` puts in another subscribed scope.
- **`seen`.** `seen` holds, for each id the attempt saw, the row as of its page, so a settle commit can write the row back when a sibling scope was revoked or evicted mid-refill.

Model: `ScopeOverlap.tla` covers S1 and S2 (followed) and S3 (never followed), range reads in flight, asynchronous settle and byIds reads, and `Leave` (eviction or revocation) while the other scope claims the row. Configurations: `scope-overlap-no-prune-byids`, `scope-overlap-no-delete-byids`, `scope-overlap-no-fresh-byids`, `scope-overlap-no-reread`, `scope-overlap-no-range-fence` and `scope-overlap-no-auth-byids`.

### 6.5 `scopeRemoval` replication and promotion

`ReplicationUpdate` in `platform/packages/engine/src/replication.ts` gets a second `kind`:

```ts
{ key: string; kind: "scopeRemoval"; ids: string[]; scope: string;
  reason: "deleted" | "moved" | "evicted" | "revoked"; cursor: number | null }
```

- **Publish.** After its disk transaction, the host calls `host.publish([...scopeRemovals])`, then `host.tee` sends the commit's other patches, with the removed ids stripped by the same exclusion that `withoutEvictionPatches` uses. The host publishes a removal also for a row it keeps under a deferral.
- **Order with other writes.** `host.tee` runs synchronously inside `_setIDBWrite` (`web/store/sync-replication.ts:709-721`, stack tip), while a scope commit awaits its transaction. A scope commit holds the tee from its entry into `writeScopeCommit` until SQLite step 3 resolves (6.2) — for Dexie, until its transaction commits: another write in that window queues the patches and state it would have teed and sends nothing. When the commit is done, the host publishes the commit's `scopeRemoval` updates first and then the queued tees in call order. No plain `remove` of a row of the commit goes out ahead of its `scopeRemoval`, and the host's shadows move in the order the followers see.
- **Snapshot.** `sendSnapshot` gets an option `omit(key, id)`; the host passes its deferred rows and sends one `scopeRemoval` per key for them after the chunks.
- **Follower apply.** `_applyScopeRemovals(update)` removes each id unless it is protected (6.3; the checks of `computePurgeSet` in web `store/scope-subscription-candidates.ts`) or held by an open page (7), in which case it records a follower deferral. `reason: "revoked"` ignores protections and drops open pages.
- **Promotion.** `becomeElectedHost` (`apps/web/store/sync-replication.ts:703-726`) runs these steps in this order. It starts the host (`promoteToHost`), calls `persistSkipped`, and sends `PROMOTED` only after they resolve:
  1. read `scopeTombstones` and apply each tombstone to the store (purge);
  2. read every scope cursor record, `scopeDeferredRemovals`, and the rows of the scope-scoped collections from disk;
  3. `_reconcileOutbox(await loadOutbox())`, so the protection set is settled before the merge below judges it;
  4. replace the scope-scoped collections, the scope cursors and the deferrals with the disk set; never take the union. A row or a cursor that the disk lacks is dropped: a cursor kept from memory for a scope the disk evicted would leave that scope empty for good. A row of the window that any protection of 6.3 holds stays, also when the disk lacks it: its own `pending` locks, an unretired outbox entry, a stub id (`chatstub-`, `temp_`, `projstub-`), `isProtectedChatState`, `holdsUnsentComment`, or an open page. Such a row gets a deferral only when the disk lacks it or already defers it, and only such a row is written to disk with its deferral. No other row is written. "Replays its own unsent writes" means two things: the outbox entries go on to the server as usual, and the `pending` locks keep the window's optimistic fields through this merge;
  5. never write a scope cursor lower than the one read in step 2.

  `persistSkipped` leaves out the scope-scoped collections and the scope records, which step 2 adopted from disk.

- A host reload of a revoked scope publishes the revocation again.

Model: `Failover` in `ScopeReplica.tla`, configuration `scope-replica-no-promote-tombstone`.

## 7. Open rows that leave the store

- **The mark and the kept row.** They live in one per-window collection, `removedRows: Record<"<windowId>:<rowKey>", { _id: "<windowId>:<rowKey>"; mark: "probing" | "deleted" | "moved"; movedTo?: string; row: object; shortId?: string; scope: string; at: number }>`:
  - `_id` is the key, `<windowId>:<rowKey>` for both. Every persisted collection is a `kind: "collection"` table keyed on `_id`: without it Dexie's `bulkPut` throws `DataError`, the SQLite writer drops the row (`apps/web/store/persistence/sqlite/collections.ts:111`) and the native writer skips it (`apps/web/store/idb-cache.native.ts:276`);
  - the key is `<windowId>:<rowKey>`, so the entry is `removedRows[windowId + ":" + rowKey]`. **Why a namespaced key, not a per-window record:** a `perWindow: true` collection is one disk table for every window of the origin (`apps/web/store/followerPersistence.ts:15`), and a key that named only the row let one window's boot or close delete another window's entry. With the window in the key, `dropAtBoot`, `closeRemoved` and `dropForScope` touch only keys with their own window's prefix, a window never reads or writes another window's key, and the existing `perWindow` persistence, on the host and on a follower, needs no new record kind;
  - it is registered in `clientSyncRegistry.ts` with `perWindow: true` persistence, so a follower persists it too;
  - it is classified `local` for replication, so it never reaches a window that does not have the page open;
  - `row` is the parent list row as the window last held it; `shortId` is copied from `row.short_id` when the row has one, so the write guard (below) resolves a `shortId` argument without walking `row`; `scope` is the scope whose removal marked the row; `at` is the epoch millisecond of the mark.
- **`windowId`.** The window draws `crypto.randomUUID()` at first use and keeps it under a `sessionStorage` key (`codecast-window-id`), so a reload keeps it and a new tab draws a new one. `sessionStorage` is exactly that scope: per tab, so two tabs never share a prefix on one disk table, and across a reload, which must keep the prefix for the boot rule below. `localStorage` would make two tabs collide; a fresh UUID per boot would let a reload lose the prefix it drops from.
- **Entries of closed tabs.** At boot, the window drops every entry whose prefix is another window's and whose `at` is older than 7 days, beside the boot rule below for its own prefix. Chosen over dropping entries with no live window: there is no reliable per-tab liveness signal a boot can query — a broadcast channel hears only the tabs alive at that instant, and a frozen or backgrounded tab answers nothing — while an age bound is local, monotone and self-cleaning. A dead tab's younger entries are harmless: no window reads another window's prefix, and the scope purge below and the version reset (3.5) clear them wholesale.
- **Removal of an open page's row.** When a removal with reason `deleted` or `moved` hits a row whose page is open on the window:
  - the parent row leaves its shared collection as usual, so lists and direct readers of `plans` and `projects` never see it;
  - the window copies the row into `removedRows` with `mark: "probing"`, and sends one single-id byIds probe;
  - returned: `moved`, with `movedTo` and an "Open in new location" action that opens the row's canonical page; omitted: `deleted`;
  - an answer applies only while the mark is still `probing` (model configuration `scope-replica-no-probe-fence`);
  - an `unauthenticated` answer applies nothing: the mark stays `probing` and the probe is sent again when `AUTH_RESTORED` fires (5.3; model configuration `scope-replica-no-probe-auth`). It never reads as `deleted`.
- **Reading.** The open page reads `docs[id] ?? removedRows[windowId + ":docs:" + id].row`, and the same for tasks, plans and projects. Detail rows (`docDetails`, `taskComments`) stay as they are: a live detail query keeps writing them, and no mark lives on them.
- **Eviction and revocation.** Eviction never marks and never probes: a row that an open page holds stays in its collection with a deferral (6.3) until the page closes. Revocation drops the open page and the `removedRows` entries of the scope under this window's prefix, and the host's purge also runs `dropForScope` for every other window's prefix: revocation is global (5.3), and it is the one write of `removedRows` that crosses prefixes.
- **Closing.** Closing the page deletes its `removedRows` entry and applies a deferral that only the open page held. An upsert of the row deletes the entry (the row is back).
- **Boot.** Hydration keeps a `removedRows` entry only when this window's restored view has that row's page open, drops every other entry with this window's prefix, and drops every other window's entry older than 7 days (above).
- **Read-only, by the row an action targets.** The engine middleware (`platform/packages/engine/src/middleware.ts`, stack tip) gets a write guard, `_setWriteGuard((actionKey, args, targets) => string | null)`. A patch-only guard is not enough: once the parent row moved into `removedRows`, `updateTask`, `updatePlan`, `updateProject` and `updateDoc` find no row and draft zero patches, yet the engine still enqueues and dispatches the mutation (`middleware.ts:2357-2361,2426-2428`). So:
  - an action declares the row keys it targets. `action()` and `asyncAction()` (`middleware.ts:187-196`) take a second argument, `{ targets: (state, ...args) => string[] }`: `action(updateDoc, { targets: (state, id) => ["docs:" + id] })`. The declaration receives the state because the tasks and plans actions take a positional `shortId` (`apps/web/store/slices/tasks-slice.ts:313-544`, `apps/web/store/slices/plans-projects-slice.ts:225-240`), and a `shortId` names no row until it is resolved. The resolver looks the value up against the live rows by `short_id` (and by `_id`, where the action does), and against this window's `removedRows` entries by `shortId`: an entry whose `shortId` matches, or whose stored row's `_id` matches, yields its own key `<windowId>:<collection>:<id>`. A target that resolves only through `removedRows` is refused below; the declaration still returns it, so the guard sees the reason. The wrapper (`wrapAction`, `:2450-2472`) hands the declaration to `runAction` (`:2328`), which calls it with the action's arguments before the recipe runs. An action without a declaration targets nothing and is checked on its patches, as before.
  - the declarations, for every action in those two slices:
    - `updateTaskStatus(shortId, status, subtaskResolution)`: the keys of every task whose `short_id` is `shortId`, and of their `removedRows` entries; when `status` is `done` or `dropped` and `subtaskResolution` is `cascade`, every task under them through `parent_id`;
    - `updateTask(shortId, fields)`: the same resolution, plus the row named by `fields.parent` (`short_id` or `_id`), which the recipe reads;
    - `addBlocker`, `removeBlocker`, `removeBlocks`, `relateTasks`, `unrelateTasks`: both endpoints, the first and second arguments, each resolved by `short_id` or `_id` against live rows and `removedRows` (the edge helpers write both rows);
    - `addWait`, `removeWait`: the first argument's row;
    - `addTaskComment`: the task row the `shortId` resolves to (the guard also checks the paired `taskComments` detail key);
    - `updatePlan(shortId, fields)`: the plan resolved by `short_id` or `_id`;
    - `updateProject(id, fields)`: `projects:<id>`;
    - `setProjectLead(projectId, roleId)`: `projects:<projectId>`;
    - `createTask`, `createPlan`, `createProject`, `ensurePlanDoc`, `assignTaskToAgent`: no declaration — they write a stub or nothing, and a stub id is protected anyway (6.3); `rollbackWait` and `removeTaskStub` are `sync()` and unchecked;
  - `runAction` runs the guard for `action()` and `asyncAction()` alike (`isAct || isAsyncAct`, `:2361,2426`), before the draft. The store's guard returns a refusal when a target, or its paired detail key (`docDetails` ↔ `docs`, `taskComments` ↔ `tasks`), has a `removedRows` entry of this window, and also for a patch to such a key.
  - a refusal throws `RowRemovedError` and does nothing else: no draft, no commit, no persistence, no tee, no outbox entry, no dispatch. The page shows the mark's action and keeps what the person typed, so nothing is lost; the person opens the row in its new location or dismisses it.
  - `sync()` writes are not checked.
  - This is a change to a vendored package: edit `platform/packages/engine`, run `scripts/vendor-platform.sh --test`, run `scripts/vendor-platform.sh --write-manifest`, and commit the manifest.
- **Writers.** Every writer of `removedRows` is a function in one module, web `store/removed-rows.ts`: `markRemoved`, `applyProbeAnswer`, `closeRemoved`, `clearOnUpsert`, `dropForScope`, `dropAtBoot`. The source guard allows only that module (9).

Model: `DetailStep`, `ProbeServe`, `UnauthProbe` and `ProbeReply` in `ScopeReplica.tla`, rule `DetailHonest`.

## 8. Heads wire format

Request: `getHeads({ scopes })`, at most 16 scopes per chunk and 64 in all. Reply, aligned with the request:

```json
{ "a": 1, "v": 1, "h": [[1000000000, 999000000], null] }
```

- `a` is 1 when the caller is signed in, else 0, and then `h` is empty.
- `v` is `SNAPSHOT_PROTOCOL`.
- `h[i]` is `[position, floor]` for `scopes[i]`, or `null` when the caller may not read that scope.
- `resolveHeadsScopes` returns one entry per input index in input order, with no filtering and no dedupe, and throws above 64.
- Each chunk keeps the exact `scopes` array it sent with its reply, and pairs `h[i]` with `scopes[i]`.

The current reply is 88 bytes for one `user:` scope at position 1 (trace 9). The new one, `JSON.stringify` of `{ a: 1, v: 1, h: [[1, 0]] }`, is 25 bytes at position 1 and 42 bytes at position 1,000,000,000 with floor 999,000,000; each digit adds a byte. The 96-byte budget in `apps/web/perf/sync-budgets.ts:5` stays.

## 9. Single-writer source guard

A guard test (web `store/__tests__/scope-machine.guard.test.ts`) scans the production `.ts` and `.tsx` files of `apps/web` (with `scripts` and `perf`), `apps/mobile`, `packages` and `platform/packages/engine`. It fails when:

1. Code outside `scope-subscription-machine.ts` assigns or deletes `scopeMachine`, `scopeSubscriptions` (other than `viewScopes` and `peerViews`) or `syncLogScopeStamps`.
2. Code outside `store/deferred-removals.ts` (`deferRemoval`, `applyDeferredRemovals`, `cancelDeferral`, `dropDeferrals`) assigns or deletes `deferredRemovals`.
3. Code outside `store/removed-rows.ts` (7) assigns or deletes `removedRows`.
4. `setState(...)` names any of those keys.
5. A stored `scopeRevocations` or `scopeSubscriptions.denied` exists (they are selectors).
6. `recordSyncMeta` or `clearSyncMeta` is called with a `synclog:` key, a scope key helper call, or any variable in a file that imports a helper.
7. Anything writes `syncMeta[...] =`, `delete ...syncMeta[...]`, `syncTable("syncMeta", ...)` or `setState` with `syncMeta`, except:
   - `recordSyncMeta` and `clearSyncMeta` in `inboxStore.ts`, which reject `synclog:` keys at run time;
   - `clearProtectedInboxMemory`;
   - the replicated `syncMeta` commit in `sync-replication.ts`;
   - the scope cursor executor, `scope-subscription-machine.ts`, whose `scopeMetaKey(...)` writes are the one home of a scope cursor;
   - the boot merge in `inbox-hydration.ts`, which sends `HYDRATED_FROM_DISK`.

## 10. Census of scope state writers

Paths starting with `web/` are relative to `apps/` on the cutover branch.

| Site                                                                                                                                     | Key                                                           | How                                                 | Role     | Disposition                                                                                                                                                    |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | --------------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `web/store/slices/scope-subscription-machine.ts:626-683`                                                                                 | `scopeMachine`, `syncMeta` cursor                             | assign, replace                                     | host     | executor; keep                                                                                                                                                 |
| `web/store/slices/scope-subscription-machine.ts:410-418`                                                                                 | cursor, `syncLogScopeStamps`                                  | `delete`                                            | host     | executor; keep                                                                                                                                                 |
| `web/store/slices/scope-subscription-machine.ts:501-576,726-744`                                                                         | `scopeSubscriptions`, `scopeRevocations`, `denied`, `pending` | assign, `delete`                                    | host     | executor; `scopeRevocations` and `denied` become selectors (5.1)                                                                                               |
| `web/store/slices/scope-subscription-slice.ts:133`                                                                                       | `scopeSubscriptions`                                          | `= result.state`                                    | host     | move: the reconcile sends `SUBSCRIBE` and `EVICT` only                                                                                                         |
| `web/store/slices/scope-subscription-slice.ts:183-187,478-484`                                                                           | rows                                                          | purge outside an event                              | host     | delete; eviction runs only from `EVICT`                                                                                                                        |
| `web/store/slices/scope-subscription-slice.ts:41,92,621-643`                                                                             | `scopeRevocations`, `pending`                                 | assign                                              | both     | delete the stored copy                                                                                                                                         |
| `web/store/slices/scope-subscription-slice.ts:406,422,705-717`                                                                           | `scopeViewTargets`, `peerViews`                               | assign, spread                                      | both     | allowed (view inputs)                                                                                                                                          |
| `web/store/slices/scope-subscription-slice.ts:720-749`                                                                                   | `pending`; `purgeTeamScopeRows`                               | `delete`                                            | none     | delete (no production caller)                                                                                                                                  |
| `web/store/scope-subscription-candidates.ts:480-485`                                                                                     | none (reader)                                                 | `isProtectedChatState`                              | both     | drop `sync_local_only` (6.3)                                                                                                                                   |
| `web/store/inboxStore.ts:12736-12769`, `:11153-11157`                                                                                    | `syncMeta`                                                    | `recordSyncMeta`, `clearSyncMeta`                   | host     | keep; reject `synclog:` keys                                                                                                                                   |
| `web/store/inboxStore.ts:10142-10174`                                                                                                    | rows                                                          | `_applyReplicatedRemovals`                          | follower | keep for plain removes; scope removals use `_applyScopeRemovals` (6.5)                                                                                         |
| `web/store/inboxStore.ts:14220-14225`                                                                                                    | `syncLogScopeStamps`                                          | raw `set()`                                         | host     | move into the executor                                                                                                                                         |
| `web/store/inboxStore.ts:14789`                                                                                                          | every key                                                     | `setState(reset)`                                   | both     | keep; `SIGN_OUT` runs first                                                                                                                                    |
| `web/store/sync-replication.ts:447-479`                                                                                                  | whole `syncMeta`                                              | `syncTable("syncMeta", singleton)`                  | follower | keep as the replicated commit                                                                                                                                  |
| `web/store/sync-replication.ts:644-741` (stack tip)                                                                                      | role, IDB writer, host start, `persistSkipped`                | solo fallback, demotion, promotion                  | both     | change: scope machines persist only with `holdsLock`; promotion steps before host start (6.5)                                                                  |
| `web/store/sync-replication.ts:709-721` (stack tip)                                                                                      | tee                                                           | `withoutEvictionPatches`                            | host     | strip and publish scope removals; hold the tee while a scope commit awaits its transaction (6.5)                                                               |
| `web/store/storage-transport.ts:140-152`                                                                                                 | follower persistence                                          | `perWindow` keys                                    | follower | keep; `removedRows` is `perWindow` (7)                                                                                                                         |
| `web/store/inbox-hydration.ts:398`                                                                                                       | `syncMeta` and more                                           | `setState(updates)`                                 | both     | keep; read scope records; send `HYDRATED_FROM_DISK`; drop stale `removedRows`                                                                                  |
| `web/store/idb-collection-diff.ts:40-126`                                                                                                | disk delete gate                                              | `deleteAllowed`                                     | host     | delete ledger (6.2)                                                                                                                                            |
| `web/store/persistence/collection-writer.ts:81-232`                                                                                      | Dexie rows                                                    | per-table transactions                              | host     | `writeScopeCommit` behind `withScopeCommit` (6.2)                                                                                                              |
| `web/store/persistence/idb-liveness-lane.ts:165-263`                                                                                     | `syncMeta` blob, `livenessRows`                               | delayed flush                                       | host     | leave out `synclog:v1:*`; drop ids that a scope commit wrote or deleted (6.2)                                                                                  |
| `web/store/persistence/sqlite/collections.ts:94-216`                                                                                     | SQLite rows and meta                                          | one transaction                                     | host     | delete ledger; scope records; outbox re-check (6.2)                                                                                                            |
| `web/store/idb-cache.native.ts:254-319,1157`                                                                                             | native rows and meta                                          | no transaction                                      | host     | delete ledger; rows before cursor; `cacheSchemaVersion` (3.5)                                                                                                  |
| `web/store/persistence/db.ts:46`, `web/store/persistence/sqlite/schema.ts:17-30`                                                         | cache versions                                                | constants, open                                     | both     | clear on version change (3.5)                                                                                                                                  |
| `web/store/persistence/outbox.ts:19-62`                                                                                                  | shared outbox                                                 | put, delete                                         | all      | post on `codecast-outbox-v1:<principalId>` (6.3)                                                                                                               |
| `web/store/scope-row-home.ts:1-60`                                                                                                       | none (reader)                                                 | `rowHomeScope`                                      | both     | replaced by the client adapter of `scopesForEntity` (6.4)                                                                                                      |
| `web/store/clientSyncRegistry.chat.ts`, `web/store/clientSyncRegistry.ts:2574-2625`                                                      | registry                                                      | entries                                             | both     | register `chatThreadSummaries` and `removedRows` (4.4, 7)                                                                                                      |
| `platform/packages/engine/src/replication.ts:20-45`                                                                                      | `ReplicationUpdate`                                           | type                                                | both     | `scopeRemoval` (6.5)                                                                                                                                           |
| `platform/packages/engine/src/replicationRuntime.ts:110-183`                                                                             | `sendSnapshot`                                                | snapshot                                            | host     | `omit` option (6.5)                                                                                                                                            |
| `platform/packages/engine/src/middleware.ts:1278-1300,1383-1492,2328-2472,2631-2645` (stack tip)                                         | protections, drafts                                           | hooks                                               | all      | `_setProtectionReleased`, `_setProtectionReady`, `_trackOutboxEntry`, `_untrackOutboxEntry`, `_reconcileOutbox`, `_setWriteGuard` with action targets (6.3, 7) |
| `web/scripts/inbox-log-probe.ts:52`, `web/scripts/sync-probe.ts:91-93`                                                                   | cursor                                                        | `recordSyncMeta(scopeMetaKey(...))`                 | probe    | go through `transitionScope`                                                                                                                                   |
| `web/hooks/use-sync-change-feed.ts:165-214`                                                                                              | rows                                                          | byIds omission plants an exclude                    | host     | ledger, no exclude (2.4)                                                                                                                                       |
| `apps/server/convex/lib/chatRows.ts:13-18`, `apps/server/convex/lib/taskComments.ts:111`                                                 | `home_scope`, task fields                                     | manual stamps                                       | server   | delete; the interceptor writes them (3.1)                                                                                                                      |
| `apps/server/convex/taskCommentRepair.ts:32-34`, `apps/server/convex/signals.ts:2160-2166,2210-2212`                                     | task `updated_at`, `last_comment_at`                          | manual patch after a `task_comments` write          | server   | delete the task patch; the interceptor writes the stamps (3.1)                                                                                                 |
| `apps/server/convex/lib/access.ts:323-344`                                                                                               | `home_scope`                                                  | manual patch in `recomputeWorkspaceForConversation` | server   | patch `workspace` only; the interceptor derives `home_scope` (3.1)                                                                                             |
| `apps/server/convex/taskWebUpdate.ts:428-440`                                                                                            | a task and its comments                                       | delete the comments, then the task                  | server   | delete the task first (3.1)                                                                                                                                    |
| `apps/server/convex/taskWebList.ts:299-300`, `docs.ts:1283-1284`, `plans.ts:1896-1897`, `projects.ts:340-341`, `inboxShelves.ts:487-488` | byIds replies                                                 | empty list with no user                             | server   | `{ status: "unauthenticated" }` (2.1)                                                                                                                          |
| `apps/server/convex/chat.ts:1030-1047`                                                                                                   | `threads` of `messagesByIds`                                  | a root with no live reply is left out               | server   | keep; the client deletes the summary of a root the reply leaves out (4.4)                                                                                      |

## 11. Observed traces

`apps/server/convex/interest-scope-sync.trace.test.ts` runs the real Convex handlers with `convex-test`. The fixture has a team with an owner and a teammate, an outsider, two projects, 6 tasks, 130 docs and 5 plans in the main project, a task in the other project, a personal task, a team doc without a project, a teammate's task, a conversation, and a channel. The drain runs only when the test calls `syncOutbox.drain`. The keyset and settle readers in the test are references for 2.3 to 2.5.

| #   | Test                                                   | What it shows                                                                                                                                                   |
| --- | ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | a save opens an outbox slot at position 0              | the head moves only when the drain runs                                                                                                                         |
| 2   | a task moved between keyset pages                      | the pages keep a task that moved out and miss one that moved in; the paged settle with pending slots is exact before the drain                                  |
| 3   | a doc deleted after its page                           | 11 keyset pages keep the deleted doc; the settle read removes it                                                                                                |
| 4   | keyset pages that close at a byte cap                  | the cap is checked before a row is added; every doc once, no page above the cap                                                                                 |
| 5   | the settle read projects actions and pending slots     | with cargo on: the owner gets upserts with cargo; an outsider gets deletes without cargo                                                                        |
| 6   | the user scope log holds owned rows and assigned tasks | the `user:` log and the owned and assignee reads agree                                                                                                          |
| 7   | a team row without a project fans to its dir scope     | the `dir:` log and keyset read agree; `projects` carry no `home_scope` today                                                                                    |
| 8   | chat messages never reach the change log               | 9 messages and no actions, slots or head for the channel                                                                                                        |
| 9   | the heads reply grows with the digits of its positions | 88 bytes for one `user:` scope at position 1; each digit adds one byte                                                                                          |
| 10  | byIds queries with no user                             | tasks, docs, plans, projects and inbox sessions each answer an empty list, the same shape as authorized absence; with a user the task comes back                |
| 11  | two server paths write the task's fields themselves    | `restoreSessionAuthor` patches the task's `updated_at` and `last_comment_at` (and opens a task slot); `recomputeWorkspaceForConversation` rewrites `home_scope` |

Run: `cd apps/server && bun test convex/interest-scope-sync.trace.test.ts`.

## 12. TLA+ models

Three models compose: `ScopeReplica` and `ScopeOverlap` take a settle as one exact step, which `ScopeSync` proves (`RefillExact`).

- **`tests/models/ScopeSync.tla`**: the refill protocol of one scope:
  - moves, deletes, the late drain, retention, revocation and restoration;
  - cold starts at `floor = 0` and `floor > 0`;
  - head pushes and `latestHead`;
  - snapshot, settle and range reads;
  - replies fenced by attempt and account epoch;
  - `unauthenticated` replies that park until `AuthRestored`, which is level-triggered: signed in, page visible and heads `a = 1` (`LevelAuthReissue`), with a sign-out, a sign-in and a page-hide in the environment; the reissue is a resend that reads no retry timer, and the heads subscription's first reply (`HeadsReply`) is in `Next`;
  - a restart, a revocation, an eviction, the breaker and a host change that clear the park;
  - host changes that never read the server floor;
  - sign-out, eviction, the breaker, and liveness under weak fairness.
- **`tests/models/ScopeReplica.tla`**: the stores of one scope across two windows and the disk:
  - exact host commits, persisted and replicated;
  - per-window knowledge of the shared outbox and the enqueue message;
  - the Dexie commit's outbox re-check inside its transaction, which reports a protection only it saw back into the host's memory;
  - the SQLite commit's three steps around its outbox read in IndexedDB (`CommitStart`, `CommitWrite`, `SqliteRestores`), and the re-check after the transaction that removes a row kept or deferred under a protection that retired while the commit ran (`PostCommitRecheck`);
  - the generation rotation (`Rotate`), which empties the file, keeps the protected rows and leaves the scope unbacked: under `RotationRefill` the next commit refills the rows, the memory tombstones and deferrals and the cursor into the new file together; without it the liveness flush writes the memory cursor into the fresh file (`CursorFlush`) and a reload serves a caught-up cursor over a file that lacks the rows;
  - deferrals released on every window at retire;
  - host and follower reloads that take row data only from disk;
  - promotion that applies tombstones and merges the disk without writing;
  - revocation purges;
  - eviction that keeps an open row without a mark or probe;
  - the asynchronous probe with its fence and its unauthenticated answer.
- **`tests/models/ScopeOverlap.tla`**: one row in S1 and S2 (followed) and S3 (never followed): moves, deletes, retention, range reads in flight (the reply carries the action as of the answer and commits later), log applies, asynchronous settle and byIds reads, a range upsert that another scope's write made older and that goes through byIds (`RangeFence`), an unauthenticated byIds answer that waits (`ByIdsAuth`), an unheld delete that records the sequence (`RecordUnheldDelete`), re-read on conflict, and eviction or revocation while the other scope claims the row. One settle, byIds or range request is in flight at a time; a log read of the other scope while one is in flight is one step.

Budgets: `ScopeSync` 3 (liveness 2, liveness mutations 1), `ScopeReplica` 4 (5 for `no-disk-outbox-check`), `ScopeOverlap` 4. Each configuration runs in about 15 s or less locally; the largest, `scope-overlap`, is 1,838,189 distinct states.

| Configuration                            | Guard removed                                                                            | Result                                                                                                                                                                                     |
| ---------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `scope-sync`                             | none                                                                                     | `RefillExact`, `LiveExact`, `NoCrossAccount`, `RevokedGone` hold                                                                                                                           |
| `scope-sync-liveness`                    | none                                                                                     | `Converges` holds                                                                                                                                                                          |
| `scope-sync-no-attempt-fence`            | accept a reply of an earlier attempt                                                     | `RefillExact` fails                                                                                                                                                                        |
| `scope-sync-no-pending-in-settle`        | last settle call without pending slots                                                   | `RefillExact` fails                                                                                                                                                                        |
| `scope-sync-no-floor-restart`            | settle on after the floor passed the anchor                                              | `RefillExact` fails                                                                                                                                                                        |
| `scope-sync-no-epoch-fence`              | accept a reply of the previous account                                                   | `NoCrossAccount` fails                                                                                                                                                                     |
| `scope-sync-no-latest-head`              | drop head pushes while a read is in flight                                               | `Converges` fails                                                                                                                                                                          |
| `scope-sync-no-auth-reissue`             | the parked request is never reissued                                                     | `Converges` fails: the parked request is never sent                                                                                                                                        |
| `scope-sync-no-auth-level`               | reissue only on an edge (heads `a = 0 → 1`, a sign-in, the page becoming visible)        | `Converges` fails: a token refresh turns a reply unauthenticated while the window is signed in, visible and has heads `a = 1`; no edge follows, and the parked request is never sent       |
| `scope-sync-no-breaker-cooldown`         | the breaker never closes                                                                 | `Converges` fails                                                                                                                                                                          |
| `scope-replica`                          | none                                                                                     | `LiveExact`, `FollowerSynced`, `NoLostLocalWrites`, `DetailHonest`, `RevokedGone`, `DeferralJustified` hold                                                                                |
| `scope-replica-no-persist-prune`         | prune kept on disk                                                                       | `LiveExact` fails after a reload                                                                                                                                                           |
| `scope-replica-no-replicate-removal`     | prune not replicated                                                                     | `FollowerSynced` fails                                                                                                                                                                     |
| `scope-replica-no-follower-protect`      | the follower removes a protected row                                                     | `NoLostLocalWrites` fails                                                                                                                                                                  |
| `scope-replica-no-dirty-protect`         | the host removes a protected row                                                         | `NoLostLocalWrites` fails                                                                                                                                                                  |
| `scope-replica-no-disk-outbox-check`     | the Dexie disk delete trusts the window's view of the outbox                             | `NoLostLocalWrites` fails after a follower reload                                                                                                                                          |
| `scope-replica-no-sqlite-restore`        | a SQLite commit does not read the outbox again after its transaction                     | `NoLostLocalWrites` fails: a follower enqueues after the commit's read and before its transaction, the commit deletes the row, and the follower loses it on reload                         |
| `scope-replica-no-post-commit-recheck`   | a commit never re-checks the rows it kept or deferred                                    | `DeferralJustified` fails: a SQLite commit keeps a row under a protection its read saw, the entry retires before the write, and the deferral strands with no protection and no open detail |
| `scope-replica-no-rotation-refill`       | a rotation leaves the memory cursor servable and the flush writes it into the fresh file | `LiveExact` fails after a reload: the window is caught up over a fresh file that lacks the rows, and no scope refills                                                                      |
| `scope-replica-no-probe-fence`           | a probe answer applies after the page closed or the row came back                        | `DetailHonest` fails                                                                                                                                                                       |
| `scope-replica-no-probe-auth`            | an unauthenticated probe answer reads as `deleted`                                       | `DetailHonest` fails: a moved row is marked deleted                                                                                                                                        |
| `scope-replica-no-follower-pinned-purge` | a follower with the page open keeps it when the replicated revocation arrives            | `RevokedGone` fails                                                                                                                                                                        |
| `scope-replica-no-promote-tombstone`     | a promoted window serves before applying the tombstone                                   | `RevokedGone` fails                                                                                                                                                                        |
| `scope-overlap`                          | none                                                                                     | `OverlapExact` holds                                                                                                                                                                       |
| `scope-overlap-no-prune-byids`           | a prune skips a row another scope claims                                                 | `OverlapExact` fails: a deleted row survives both settles                                                                                                                                  |
| `scope-overlap-no-delete-byids`          | a log delete removes directly                                                            | `OverlapExact` fails: a moved row is lost                                                                                                                                                  |
| `scope-overlap-no-fresh-byids`           | an answer overrides a newer write                                                        | `OverlapExact` fails                                                                                                                                                                       |
| `scope-overlap-no-reread`                | a conflicting answer is skipped, not read again                                          | `OverlapExact` fails: an older range upsert lands after a byIds request, the answer that would remove the row is skipped, and the eviction leaves a deleted row standing                   |
| `scope-overlap-no-range-fence`           | a range upsert that another scope's write made older is applied as is                    | `OverlapExact` fails: R moves to another scope, the older reply puts the old claim back, that scope is evicted, and R is lost while the other is caught up                                 |
| `scope-overlap-no-auth-byids`            | an unauthenticated byIds answer reads as absence                                         | `OverlapExact` fails: a held row the server still has in a followed scope is removed                                                                                                       |
| `scope-overlap-no-unheld-record`         | an unheld delete records no sequence                                                     | `OverlapExact` fails: a settle in flight brings a deleted row back when a sibling is evicted, and the client is caught up holding a deleted row                                            |

Run: `JAVA_HOME=/opt/homebrew/opt/openjdk bun tests/models/run-models.ts`.

## 13. Coverage for each cell

| Cell                                                                 | Coverage                                                                                                                                                                                                                                                                              |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2.1, 2.5, 2.6 cursor, empty calls at the scan limit, `extra` limits  | Traces 3, 4; unit with 1,200 out-of-window conversations and equal keys                                                                                                                                                                                                               |
| 2.2 exact composition                                                | `RefillExact` and 3 mutations; traces 2, 3                                                                                                                                                                                                                                            |
| 2.3 projection, pending slots, `parent_id`, co-owners                | Trace 5; unit for channel slots and for an access-stripped conversation with `scope_removed`                                                                                                                                                                                          |
| 2.4 re-read on conflict, no exclude                                  | `ScopeOverlap`, `no-fresh-byids`, `no-reread`; unit for the ledger and the three-read limit                                                                                                                                                                                           |
| 3.1 interceptor as single writer, `TRACKED`                          | Unit per table (including slackSync direct patches); `functions.guard.test.ts`                                                                                                                                                                                                        |
| 3.2 coverage, admission, collection mapping, de-duplication          | Trace 6; unit for conversations and a self-assigned task                                                                                                                                                                                                                              |
| 3.3 row shapes                                                       | Unit: snapshot row deep-equals the byIds row                                                                                                                                                                                                                                          |
| 3.4 windows                                                          | Unit: window edges; 501 timeline rows; `replyAsAnchor`; a 600-reply thread; scrollback with an open thread                                                                                                                                                                            |
| 3.5 cache reset                                                      | Unit per engine: a cache at the old version keeps only the outbox and owner after open                                                                                                                                                                                                |
| 4.1 channel access                                                   | Unit for every row of the table; `canAccessChannel` makes one membership lookup                                                                                                                                                                                                       |
| 4.3, 4.4 admitted gating, reactions, thread replies, byIds endpoints | Trace 8 (today); unit after the change                                                                                                                                                                                                                                                |
| 5.3 `HEAD` in every state                                            | `HeadPush`; `no-latest-head`                                                                                                                                                                                                                                                          |
| 2.1 byIds `unauthenticated` reply                                    | Trace 10 (today); unit after the change: each query's two shapes                                                                                                                                                                                                                      |
| 2.4 range reply conflict, `writer` tag                               | `ScopeOverlap` `no-range-fence`; unit that a page row never conflicts with its own settle commit                                                                                                                                                                                      |
| 5.3 `AUTH_RESTORED`, level-triggered                                 | `AuthRestored`; `no-auth-reissue`, `no-auth-level`                                                                                                                                                                                                                                    |
| 5.3 cold start at `floor = 0`                                        | `ScopeSync` `Init` with `floor \in {0, 2}`                                                                                                                                                                                                                                            |
| 5.3 paging, settle, range, stale replies, breaker                    | `RequestPage`, `RequestSettle`, `RequestRange`, `Receive`, `Fresh`, `Failed`, `Cooldown`; their mutations                                                                                                                                                                             |
| 5.3 `teamId`, `SCOPE_REMOVED`, `CLEAR_DENIAL`, tombstone clearing    | Unit on `transitionScopeState`, including `dir:T` revoked before `project:P`                                                                                                                                                                                                          |
| 5.3 `DEMOTED`, `PROMOTED`, `HYDRATED_FROM_DISK`                      | `HostChange`; `Failover`, `Reload`, `FollowerReload`; unit for tombstones at boot                                                                                                                                                                                                     |
| 5.5 solo windows in memory                                           | Unit with an ineligible solo window                                                                                                                                                                                                                                                   |
| 6.1 sequence rules                                                   | `ScopeOverlap`; `no-unheld-record` for the unheld delete's recording; unit that a page row never conflicts with its own settle commit                                                                                                                                                 |
| 6.2 ledger, records, one transaction, liveness lane                  | `no-persist-prune`, `no-disk-outbox-check`; mount tests on Dexie and SQLite, including a liveness flush after a scope delete                                                                                                                                                          |
| 6.2 SQLite three-step commit, merge and report back                  | `CommitStart`, `CommitWrite`; `no-sqlite-restore`, `no-post-commit-recheck`; mount test on SQLite: an enqueue between the read and the transaction, then a reload; mount test that a retire inside `writeScopeCommit` leaves no stranded deferral                                     |
| 6.2 scope records and the SQLite generation (#381 M12, M16)          | `Rotate`, `CursorFlush`; `no-rotation-refill`; mount test on SQLite: rotate under a caught-up scope, reload, and the scope refills through its snapshot; unit that a flush with `cursorFile !== activeEpochId` writes no `synclog:v1:*`, `scopeTombstones` or `scopeDeferredRemovals` |
| 3.5 SQLite file rotation (#381)                                      | #381's `SqliteOwnership` `NoSchemaRollback` and its `sqlite-ownership-no-older-schema-yields` config; unit that `openSchema` still throws on a mismatch                                                                                                                               |
| 6.3 outbox protocol                                                  | `EnqueueSeen`, `Ack`, `knows`; unit for the channel messages, reconcile and each release hook                                                                                                                                                                                         |
| 6.4 `scopesForEntity` and adapters                                   | `ScopeOverlap`; unit comparing the server adapter with `scopesForChange` on a fixture of every entity                                                                                                                                                                                 |
| 6.5 `scopeRemoval`, promotion order                                  | `FollowerApply`, `Failover`; `no-replicate-removal`, `no-promote-tombstone`; unit for the promotion sequence and for a write teed after a scope commit's `scopeRemoval`                                                                                                               |
| 7 `removedRows`, probe, write guard, boot                            | `DetailStep`, `UnauthProbe`, `ProbeReply`; `no-probe-fence`, `no-probe-auth`; mount tests for `RowRemovedError` on a zero-patch `action()` and `asyncAction()`, and for two windows' `removedRows` on one disk table                                                                  |
| 8 aligned heads                                                      | `bun apps/web/perf/sync-budgets.ts`; trace 9                                                                                                                                                                                                                                          |
| 9 source guard                                                       | the guard test with a fixture for each pattern                                                                                                                                                                                                                                        |

## 14. Open questions

None blocks the build. The writer's choices:

- `@codecast/sync-scopes` exports `scopesForEntity` with server and client adapters (6.4), and the outbox watch is a dedicated channel plus a reconcile on visibility and promotion (6.3).
- A range reply that another scope's write made older goes through the byIds read, and is never skipped. A skip keeps whatever claim the row had when the reply was sent, and the model shows that losing the row at the next eviction when the reply was in fact the newer one; the byIds answer is exact, and its own re-read rule covers a second conflict.
- SQLite has no reset rule of its own: #381's file rotation is the reset (3.5), and a SQLite scope commit reads the outbox before its transaction and again after it (6.3).
- `removedRows` keys carry the window id, so one disk table serves every window and no window touches another's entry (7). `windowId` is a per-tab `sessionStorage` UUID, and closed tabs' entries are collected by age at boot, not by a live-window census (7).
- Scope cursors, tombstones and deferrals follow #381's `cursorFile` gate: written to SQLite only while backed, and a rotation refills each subscribed scope through its snapshot before its cursor returns to the new file (6.2).
- An action declares the row keys it targets, and the write guard refuses by that declaration before the draft runs (7).

## 15. Resolution of the fourth review

| Finding                                                                                                                        | Resolution                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| 1 `unauthenticated` strands the scope                                                                                          | 5.1 `authWait`, 5.3 `AUTH_RESTORED`; model `AuthRestored`, `no-auth-reissue`                    |
| 2 eviction and revocation advance `lastLogApply`                                                                               | 6.1; 2.4 re-read; `ScopeOverlap` asynchronous settle, `no-reread`                               |
| 3 outbox protection protocol                                                                                                   | 6.3; 6.2 in-transaction re-check; `ScopeReplica` `knows`, `EnqueueSeen`, `no-disk-outbox-check` |
| 4 `task_comments`, single writer, `TRACKED`                                                                                    | 1, 3.1, 10                                                                                      |
| 5 scan limit and conversation index order                                                                                      | 2.1, 2.5, 2.6, 3.2                                                                              |
| 6 cache reset                                                                                                                  | 3.5                                                                                             |
| 7 marks on shared collections, write guard, direct readers, boot, guard list                                                   | 7, 9, 10                                                                                        |
| 8 promotion gating, `persistSkipped`, replay meaning, evicted probe                                                            | 6.5; `ScopeReplica` `Failover`                                                                  |
| 9 chat single writer, admitted gating, reaction patches, thread-reply `parent_id`, summaries registry, settle prune            | 3.1, 3.4, 4.3, 4.4                                                                              |
| 10 `writeScopeCommit`, liveness lane, layouts                                                                                  | 6.2                                                                                             |
| 11 `teamId`, tombstone clearing, `DEMOTED`, `latestFloor`                                                                      | 5.1, 5.3                                                                                        |
| Guesses: `ChatExtra`; `denyUntil`; table to collection; `reactionsByIds` access; meta layout; page-0 bound; single-team lookup | 2.1, 2.6; 5.1; 3.2; 4.4; 6.2; 2.5; 4.1                                                          |

## 16. Resolution of the fifth review

| Finding                                                                                                                                              | Resolution                                                                                                                                          |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 SQLite lifecycle: tables dropped in place on a version change; an outbox table assumed in the SQLite file                                          | 3.5 (#381 owns the file lifecycle); 6.2, 6.3 (the three-step SQLite commit); `ScopeReplica` `CommitStart`, `CommitWrite`, `no-sqlite-restore`       |
| 2 Unauthenticated byIds replies read as absence, by the commit and by the probe                                                                      | 2.1, 2.4, 4.4, 5.3, 7; trace 10; `ScopeOverlap` `ByIdsAuth`, `no-auth-byids`; `ScopeReplica` `UnauthProbe`, `no-probe-auth`                         |
| 3 Stale full-cargo range upserts; `byIdsStartSeq` recorded after the settle returned; a commit conflicting with its own pages                        | 2.4, 6.1; `ScopeOverlap` range requests in flight, `RangeFence`, `no-range-fence`                                                                   |
| 4 `authWait` edge-triggered; never cleared on restart, revoke, evict, demote, promote                                                                | 5.3; `ScopeSync` `AuthRestored` gated on `AuthOK`, `LevelAuthReissue`, `no-auth-level`                                                              |
| 5 Write guard on patches only; `removedRows` without `_id`; one disk table shared by windows                                                         | 7; 9; 10 (`middleware.ts` targets)                                                                                                                  |
| 6 Three second writers of the task stamps and of `home_scope`; `task_comments` delete semantics                                                      | 3.1, 10; trace 11                                                                                                                                   |
| 7 Disk-only deferral overwritten; `host.tee` during a scope commit; promotion step 3 drops protected rows, unions cursors, contradicts itself        | 6.2, 6.5, 5.3 (`PROMOTED`)                                                                                                                          |
| 8 Unheld thread replies inserted; stale thread summaries                                                                                             | 4.3, 4.4                                                                                                                                            |
| Build notes: tombstone record, new `v` in `live` and `backfilling`, `windowFloor`, a new attempt after the breaker, the source-guard list, citations | 5.1, 5.3, 9; `enrichTasks(ctx, userId, rows)` in 1 and 3.3; `middleware.ts` cited at the stack tip; the `no-reread` trace as the model now gives it |

## 17. Resolution of the sixth review

| Finding                                                                                          | Resolution                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1a `UnauthProbe` fired with no probe in flight, so `no-probe-fence` failed vacuously from `Init` | `ScopeReplica.tla`: `UnauthProbe` requires `probe = "sent"`. `no-probe-fence` now fails through a removal in flight; `no-probe-auth` still fails through a moved row marked deleted                                                                                                                       |
| 1b `HeadsReply` in `Fairness` but not in `Next`                                                  | `ScopeSync.tla`: `HeadsReply` is in `Next`; `scope-sync-liveness` checks `Converges` with it, including after `SignOut`                                                                                                                                                                                   |
| 1c `Visibility` cleared `authWait` on the visible-to-hidden edge                                 | `ScopeSync.tla`: the hidden-to-visible edge, matching `AuthFlip`'s sign-in edge                                                                                                                                                                                                                           |
| 2 scope cursors conflict with #381 M12                                                           | Decision: they follow #381's `cursorFile` rule. 6.2 (the SQLite generation); `ScopeReplica` `Rotate`, `CursorFlush`, `RotationRefill`, `no-rotation-refill`; citation updated to M12 and M16                                                                                                              |
| 3 a reissue on token refresh waits behind the retry backoff                                      | 5.3 `AUTH_RESTORED` and 5.4: a reissue is a resend that never reads `retryAt`; an edge reissues at once; any `ok` reply resets `fails`, so the backoff restarts at 1 s. The wall-clock bound is not modeled: `ScopeSync` has no clock, and its reissue fires with no environment event, which is stronger |
| 4 the write guard for the `shortId` actions of tasks and plans                                   | 7: `targets: (state, ...args) => string[]`, resolved against live rows and this window's `removedRows` by `shortId`; a declaration for every action in the two slices                                                                                                                                     |
| 5 deferrals stranded mid-commit                                                                  | 6.2, 6.3: Dexie and SQLite step 3 re-check after the transaction and run `applyDeferredRemovals` for retired protections; `CommitWrite` keeps on `readProt` only; `ScopeReplica` `PostCommitRecheck`, `no-post-commit-recheck`                                                                            |
| 6 `removedRows` across windows                                                                   | 7: each entry carries `scope` (revocation purges it under every prefix), `shortId` and `at`; `windowId` is a `sessionStorage` UUID; closed tabs' entries are dropped by age at boot                                                                                                                       |
| 7 chat summaries refreshed only for non-broadcast replies                                        | 4.3: every thread reply carries `parent_id`, and the byIds read before the commit refreshes the root's summary; only an unheld non-broadcast reply skips insertion into `chatMessages`                                                                                                                    |
| Endorsements: the range-fence deviation; byte sizes 25 and 42; the 13-state `no-reread` trace    | Kept as written; a `no-unheld-record` guard config added for the unheld delete's recording, which the reviewer confirmed is required                                                                                                                                                                      |
