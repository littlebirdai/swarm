# Interest-Scope Sync

Interest-scope sync replaces the team-wide fan-out with one change log per scope. The web client follows a set of scopes: `user:<id>`, `dir:<team>`, `project:<id>` and `channel:<id>`. For each scope it keeps a cursor into the server change log (`sync_actions`, with one head row per scope in `sync_heads`). It evicts scopes that it no longer shows. A scope without a cursor, or whose cursor is below the log floor, is refilled from a paged snapshot (`syncLog.scopeSnapshot`), settled against the log (`syncLog.scopeSettle`), and the client replaces the rows that it holds for that scope.

This document is the specification for the build pass. Section 15 maps every finding of the fourth review to the section that resolves it.

Paths that start with `apps/`, `packages/` or `platform/` name files on this branch. Section 10 also names files that the later pull requests in this stack add; those paths start with `web/` and are relative to `apps/` at the tip of the stack (branch `feat/interest-scope-cutover`; its code is the same as at commit 858666c0c, and only this document and the models changed since).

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

## 1. Facts the design depends on

| Fact                                                                                                                                                                                                                                                                | Source                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every mutation from `apps/server/convex/functions.ts` sends its sync actions through `sync_outbox`. A new slot has `position: 0`; the drain assigns the position about 25 ms later, or later under lag.                                                             | `apps/server/convex/syncOutboxWriter.ts:30-117`, `apps/server/convex/syncOutbox.ts:17-85`; trace 1                                                                            |
| The drain allocates the next head position, so a write committed after a head read gets a higher position than that read.                                                                                                                                           | `apps/server/convex/syncLog.ts:406-438`                                                                                                                                       |
| Each entity has at most one action row for each scope. A new write moves that row to the new position and merges the cargo.                                                                                                                                         | `apps/server/convex/syncLog.ts:458-570`                                                                                                                                       |
| A co-owner removal strips the cargo and access of the pending conversation slot and emits `session_owner` / `session-owner:<conversationId>` / `scope_removed`. Adding a co-owner emits a thin conversation `upsert`, never `scope_added`.                          | `apps/server/convex/changeLog.ts:233-253,627-683`                                                                                                                             |
| `getRange` returns `{ actions: [], nextFrom: from, hasMore: false }` with no auth flag when there is no user.                                                                                                                                                       | `apps/server/convex/syncLog.ts:744-746`                                                                                                                                       |
| `chat_messages` is not in the change log; a channel scope has no actions and head 0. `insertChatMessage` stamps `home_scope`, and `slackSync.ts` patches chat rows directly with `ctx.db.patch`.                                                                    | `apps/server/convex/changeLog.ts:109-125`, `apps/server/convex/lib/chatRows.ts:9-20`; trace 8                                                                                 |
| `chat.listMessages` returns roots and broadcast replies by `created_at`, keeping `!isSilentAgentRow(r) \|\| isClosedAgentPlaceholder(r)`. `replyAsAnchor` moves an older row's `created_at` to now.                                                                 | `apps/server/convex/chat.ts:891-964,6139-6162`, `packages/chat/src/agent.ts:31-50`                                                                                            |
| Private and DM channels store `workspace: "restricted:<channelId>"`. `canAccessChannel` and `canReadSyncScope` read `channel.team_id`.                                                                                                                              | `apps/server/convex/chat.ts:1580,1934`, `apps/server/convex/chatAccess.ts:85-175`, `apps/server/convex/lib/interestScopes.ts:56-90`                                           |
| Task comments live in `task_comments`. `insertTaskComment` inserts the comment and then patches the task's `updated_at` and `last_comment_at` itself. The write interceptor tracks `conversations`, `tasks`, `docs`, `plans` and `projects` only.                   | `apps/server/convex/lib/taskComments.ts:80-111`, `apps/server/convex/functions.guard.test.ts:15`                                                                              |
| byIds rows are enriched: tasks by `enrichTasks`, docs by author and plan joins, plans by `enrichPlansWithLiveness`. `getInboxSessionsByIds` admits a conversation when the caller runs it or has a `session_owners` row, and its status is `active` or `completed`. | `apps/server/convex/lib/taskEnrich.ts:150-220`, `apps/server/convex/docs.ts:1280-1360`, `apps/server/convex/plans.ts:1893-1930`, `apps/server/convex/inboxShelves.ts:484-520` |
| A disk delete passes only through `deleteAllowed`. Dexie writes each collection in its own transaction; `syncMeta` is one `db.meta` row that the liveness lane writes up to 60 s later from rows and state it captured earlier.                                     | `apps/web/store/idb-collection-diff.ts:40-126`, `apps/web/store/persistence/collection-writer.ts:81-232`, `apps/web/store/persistence/idb-liveness-lane.ts:165-263`           |
| The dispatch outbox is one Dexie table per origin and account; `enqueueDispatch` and `removeDispatch` write it and post nothing.                                                                                                                                    | `apps/web/store/persistence/outbox.ts:19-62`                                                                                                                                  |
| A follower persists only `perWindow` keys. The replication channel is `codecast-replication-v1:<version>:<principalId>`.                                                                                                                                            | `apps/web/store/storage-transport.ts:4-38,140-152`                                                                                                                            |
| Bumping `CACHE_SCHEMA_VERSION` keeps every Dexie table and `db.meta` key; a new SQLite `VERSION` makes `openSchema` throw; the native cache has no stored version.                                                                                                  | `apps/web/store/persistence/db.ts:46`, `apps/web/store/persistence/sqlite/schema.ts:20-30`, `apps/web/store/idb-cache.native.ts:1157`                                         |
| A solo window runs as host without the Web Lock until a snapshot demotes it; `becomeElectedHost` starts the host and calls `persistSkipped` at once. Shared detail writes already require `holdsLock === true`.                                                     | `apps/web/store/sync-replication.ts:105-110,651-726`                                                                                                                          |
| The heads reply on this branch is 88 bytes for one `user:` scope at position 1. Each digit adds a byte.                                                                                                                                                             | trace 9                                                                                                                                                                       |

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

The store keeps `logApplySeq`, a window counter, and `lastLogApply: Map<rowKey, number>` (6.1). Before a settle commit, and before a range commit that holds deletes or thin upserts, the client:

1. records `byIdsStartSeq = logApplySeq`;
2. runs one batched byIds read (`apps/web/hooks/sync-feed-rows.ts:35-80`, 300 ids per call; `chat.messagesByIds` and `chat.reactionsByIds` for channel entities) for:
   - every `upsert` without full cargo;
   - every `delete`;
   - every conversation of 2.3;
   - every held row that the composition leaves out and another subscribed scope claims (6.4);
3. for every row of the read, and every row that the composition writes, whose `lastLogApply[row] > byIdsStartSeq`: reads that row again with a new `byIdsStartSeq`. It never skips the row and never keeps the older answer. The other write may carry older server data than the answer, so neither may simply win. A row is read at most three times; a fourth conflict is a failure (5.4);
4. commits. For each row: returned by byIds and `scopesForEntity` (6.4) of the returned fields meets the subscribed scopes: upsert; else remove (6.2). A removal plants no `exclude`; it uses the authorized-delete ledger (6.2), so a row that comes back later through any path is accepted.

A byIds failure keeps the settle or range result in memory and retries the read with backoff (a failure, 5.4); it never stamps.

Model: `ScopeOverlap.tla`. Configuration `scope-overlap-no-fresh-byids` applies a stale answer; `scope-overlap-no-reread` skips it instead of reading again, and loses the row (a log upsert from another scope lands after the request with older data, the answer is skipped, then that scope is evicted).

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
- The build pass removes the stamping in `insertChatMessage` (`apps/server/convex/lib/chatRows.ts:13-18`) and the manual task patch in `insertTaskComment` (`apps/server/convex/lib/taskComments.ts:111`).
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

| Table           | Shape                                                                                                                                                   |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tasks`         | `taskWebList.webGetByIds` built by `enrichTasks(ctx, rows, userId, { comments: false })`, with stored `comment_count`; no `comments`, no `change_guide` |
| `docs`          | `docs.webGetByIds`: stripped, `display_title`, author fields, `plan_short_id`, `plan_status`                                                            |
| `plans`         | `plans.webGetByIds` without the `PAYLOAD_DENYLIST` fields                                                                                               |
| `projects`      | `projects.webGetByIds`                                                                                                                                  |
| `conversations` | `inboxShelves.getInboxSessionsByIds`                                                                                                                    |
| `chat_messages` | `chat.messagesByIds` (4.4)                                                                                                                              |

Enrichment reads are batched once per call.

### 3.4 Windows

- **Conversations.** Page 0 fixes `w = now - 30 days`. The `conversations` and `session_owners` tables keep only conversations whose stamp (max of `updated_at`, `_creationTime`, `inbox_stashed_at`, `inbox_dismissed_at`) is at least `w`; `windowFloor` is `w`. The prune covers only held conversations whose local stamp is at least `w`; older ones are left to `admitUnheldSessions` (`apps/web/store/cacheRetention.ts:84-101`).
- **Channel timeline.** `chat_timeline` returns the newest 500 admitted timeline rows by `created_at`; `n` counts them across calls. The last call's `windowFloor` is the `created_at` of the oldest returned row, or `null` when the channel has fewer. A `replyAsAnchor` row is in the window, because the index orders by `created_at`.
- **Channel prune.** The settle prune covers only held timeline rows of the channel with `created_at` at least `windowFloor`, and the reactions and thread summaries of the messages it prunes. It never touches non-broadcast thread replies, whose home is the thread's own read (`chat.getThread`).
- **Scrollback.** A `chat.listMessages` page below the window replaces the held timeline rows of that channel whose `created_at` is inside the page's range. It never removes a non-broadcast thread reply. Log actions apply to every held row of the channel, inside or outside the window.

### 3.5 Reset, not backfill

There is no backfill. The server data of the Swarm deployments is reset before the build ships. On the client, a version change clears the cache in each engine. The rule, in a form that the SQLite cache spec (#381, `sqlite-client-cache.md`) can adopt: **when the stored cache version differs from the code's version, the cache keeps only the dispatch outbox and the owner record, and clears everything else before the first read.**

- **Dexie** (`apps/web/store/persistence/db.ts`): the new `this.version(N)` gets `.upgrade(tx => ...)`, which clears every collection table and every `db.meta` key except the owner keys (`cacheOwner`), and keeps `dispatchOutbox`.
- **SQLite** (`apps/web/store/persistence/sqlite/schema.ts`): `openSchema` with a stored version other than `VERSION` drops and recreates every table except the outbox, and records `VERSION`; it does not throw.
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

- Each message action of a non-broadcast thread reply carries `parent_id = thread_root_id`, so a client that holds only the timeline refreshes the root's summary with one `chat.messagesByIds` call per apply.
- Reaction insert, patch and delete emit `upsert`, `upsert` and `delete` of the `chat_reactions` row, with `parent_id = message_id`.
- `sync_actions` and `sync_outbox` get an optional `parent_id` field, kept on a `delete` and projected with it.
- A message write costs one outbox slot write and one scheduled drain in its transaction, then one head patch, one action write and one slot patch in the drain. Reactions and replies never patch a shared slot.
- A channel head bump wakes the `getHeads` query of its chunk (at most 16 scopes); this replaces the live `chat.listMessages` subscription of a followed channel.

### 4.4 `chat.messagesByIds` and `chat.reactionsByIds`

```ts
chat.messagesByIds({ ids: Id<"chat_messages">[] /* at most 100 */ }) => {
  messages: ChatMessageRow[];     // admitted; tombstones and closed placeholders included
  reactions: ChatReactionRow[];   // every reaction of the returned messages
  authors: { _id, name, is_bot }[];
  threads: ChatThreadSummaryRow[];// for the roots among the ids, with channel_id
  missing: Id<"chat_messages">[];
}

chat.reactionsByIds({ ids: Id<"chat_reactions">[] /* at most 100 */ }) => {
  reactions: ChatReactionRow[];
  missing: Id<"chat_reactions">[];
}
```

- Access for both: `canReadChannel` for each distinct channel of the rows read, once per channel; a row whose channel the caller may not read is in `missing`.
- The client replaces the held `chatReactions` rows whose `message_id` is among the returned messages with the returned set.
- A reaction `delete` removes the reaction by id. Its `parent_id` names the message whose reaction set changed.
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
- Tombstones are persisted in the `scopeTombstones` meta record (6.2), written in the transaction that sets or clears `tombstoned`.
- Memory only: `seen` (6.4) and the settle actions of the attempt, `startSeq` (6.1).
- `counter` resets only with `epoch` at sign-out; attempts are never compared across windows.
- The cursor is `syncMeta["synclog:v1:<scope>"]` in memory and its own meta record on disk (6.2).

### 5.2 States

`not_subscribed`, `subscribing`, `backfilling`, `refilling`, `settling`, `live`, `breaker`, `evicted`, `revoked`.

### 5.3 State-by-event table

- **Stale** means the reply's `attempt` is not the entry's, or the window lost the host role since the request. A stale reply is dropped with no other effect.
- **Restart** means: new attempt, `page` = first cursor, empty `seen`, `fails = 0`, state `refilling`, request page 0.
- Every `ok` reply sets `fails = 0`.
- **Active** means `subscribing`, `backfilling`, `refilling`, `settling`, `live` and `breaker`.
- Every `HEAD(a=1)` first sets `latestHead` and `latestFloor`.

| State                                  | Event                                        | Guard                                             | Next                         | Effects                                                                                                                                                                                                                                                                                       |
| -------------------------------------- | -------------------------------------------- | ------------------------------------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `not_subscribed`                       | `SUBSCRIBE`                                  | candidate, not denied                             | `subscribing`                | add to `active` and a chunk; record `teamId`                                                                                                                                                                                                                                                  |
| `refilling`, `settling`                | `HEAD(a=1)`                                  | `v` differs from the entry's                      | `refilling`                  | Restart with the new `v`                                                                                                                                                                                                                                                                      |
| `refilling`, `settling`                | `HEAD(a=1)`                                  | `v` unchanged                                     | unchanged                    | nothing else                                                                                                                                                                                                                                                                                  |
| `subscribing`                          | `HEAD(a=1)`                                  | cursor null (any floor), `position > 0`           | `refilling`                  | Restart: a windowed `scopeSnapshot`, never `getRange` from 0                                                                                                                                                                                                                                  |
| `subscribing`                          | `HEAD(a=1)`                                  | cursor null, `position = 0`                       | `live`                       | stamp cursor 0 and `syncLogScopeStamps`                                                                                                                                                                                                                                                       |
| `subscribing`                          | `HEAD(a=1)`                                  | cursor set, `floor > cursor`                      | `refilling`                  | Restart                                                                                                                                                                                                                                                                                       |
| `subscribing`                          | `HEAD(a=1)`                                  | cursor set, `floor <= cursor < position`          | `backfilling`                | new attempt; `getRange(from cursor)`                                                                                                                                                                                                                                                          |
| `subscribing`                          | `HEAD(a=1)`                                  | cursor set, `position <= cursor`                  | `live`                       | none                                                                                                                                                                                                                                                                                          |
| `live`                                 | `HEAD(a=1)`                                  | `floor > cursor`                                  | `refilling`                  | Restart                                                                                                                                                                                                                                                                                       |
| `live`                                 | `HEAD(a=1)`                                  | `floor <= cursor < position`                      | `backfilling`                | new attempt; `getRange(from cursor)`                                                                                                                                                                                                                                                          |
| `live`                                 | `HEAD(a=1)`                                  | `position <= cursor`                              | `live`                       | none; the same entry object                                                                                                                                                                                                                                                                   |
| `backfilling`                          | `HEAD(a=1)`                                  | `floor > cursor`                                  | `refilling`                  | Restart                                                                                                                                                                                                                                                                                       |
| `backfilling`                          | `HEAD(a=1)`                                  | `floor <= cursor`                                 | `backfilling`                | nothing else; the read in flight continues                                                                                                                                                                                                                                                    |
| `breaker`                              | `HEAD(a=1)`                                  | any                                               | `breaker`                    | nothing else                                                                                                                                                                                                                                                                                  |
| `backfilling`                          | `RANGE(ok)`                                  | not stale, `from = cursor`                        | `backfilling` or `live`      | byIds read (2.4), then one commit: apply, stamp `cursor = nextFrom`. If `hasMore`, or `latestHead > nextFrom` and `nextFrom > from`: request `getRange(from nextFrom)` at once. If `latestHead > nextFrom` and `nextFrom = from`: a failure (5.4). Else `live` and stamp `syncLogScopeStamps` |
| `backfilling`                          | `RANGE(resync)`                              |                                                   | `refilling`                  | Restart                                                                                                                                                                                                                                                                                       |
| `backfilling`                          | `RANGE(authorized: false)`                   |                                                   | `revoked`                    | Revoke                                                                                                                                                                                                                                                                                        |
| `refilling`                            | `PAGE(ok)`                                   | not stale, `next` not null                        | `refilling`                  | apply the pages (6.1, 6.4), record `anchor`, `v` and `windowFloor`, advance `page`, request the next call; no prune, no stamp                                                                                                                                                                 |
| `refilling`                            | `PAGE(ok, done)`                             | not stale                                         | `settling`                   | as above; `page = anchor`; request `scopeSettle`                                                                                                                                                                                                                                              |
| `refilling`                            | `PAGE(restart)`                              |                                                   | `refilling`                  | Restart with the reply's `v`                                                                                                                                                                                                                                                                  |
| `refilling`                            | `PAGE(revoked)`                              |                                                   | `revoked`                    | Revoke                                                                                                                                                                                                                                                                                        |
| `settling`                             | `SETTLE(ok, last: false)`                    | not stale                                         | `settling`                   | keep the actions in memory; `page = nextFrom`; request the next call                                                                                                                                                                                                                          |
| `settling`                             | `SETTLE(ok, last: true)`                     | not stale                                         | `backfilling` or `live`      | byIds read (2.4), then one commit: composition, prune (6.2 to 6.4), stamp `cursor = head`. `backfilling` (and request `getRange(from head)`) when `latestHead > head`; else `live` and stamp `syncLogScopeStamps`                                                                             |
| `settling`                             | `SETTLE(resync)` or `SETTLE(restart)`        |                                                   | `refilling`                  | Restart                                                                                                                                                                                                                                                                                       |
| `settling`                             | `SETTLE(revoked)`                            |                                                   | `revoked`                    | Revoke                                                                                                                                                                                                                                                                                        |
| `backfilling`, `refilling`, `settling` | `RANGE`, `PAGE` or `SETTLE(unauthenticated)` | not stale                                         | unchanged                    | not a failure; set `authWait`; send nothing until `AUTH_RESTORED`                                                                                                                                                                                                                             |
| any                                    | `AUTH_RESTORED`                              |                                                   | unchanged                    | for every entry with `authWait`: clear it and reissue its request from the same `page` or cursor                                                                                                                                                                                              |
| `backfilling`, `refilling`, `settling` | failure (5.4)                                | `fails + 1 < 5`                                   | unchanged                    | `fails + 1`, `retryAt = now + backoff`; retry the same request (`settling` retries from `page`)                                                                                                                                                                                               |
| `backfilling`, `refilling`, `settling` | failure (5.4)                                | `fails + 1 = 5`                                   | `breaker`                    | keep the cursor; drop the attempt                                                                                                                                                                                                                                                             |
| `breaker`                              | `COOLDOWN_ELAPSED`                           | 5 minutes, network back, or page visible          | `refilling` or `backfilling` | `refilling` (Restart) when the cursor is null or `latestFloor > cursor`; else `backfilling` from the cursor. Then `fails = 4` (half open)                                                                                                                                                     |
| any                                    | `HEADS(a=0)`, loading, or error              |                                                   | unchanged                    | no sweep, revoke or stamp                                                                                                                                                                                                                                                                     |
| active                                 | `MISSING_IN_SWEEP`                           | chunk `a=1`; `h[i] === null`                      | `revoked`                    | Revoke                                                                                                                                                                                                                                                                                        |
| active                                 | `SCOPE_REMOVED(team T)`                      | `teamId === T`                                    | `revoked`                    | Revoke                                                                                                                                                                                                                                                                                        |
| any                                    | `SCOPE_ADDED(team T)`                        |                                                   | (row below)                  | send `CLEAR_DENIAL` to every entry with `teamId === T`; recompute candidates                                                                                                                                                                                                                  |
| `revoked`                              | `CLEAR_DENIAL`                               |                                                   | `not_subscribed`             | clear `denyUntil`; `tombstoned` stays until an authorized head                                                                                                                                                                                                                                |
| other states                           | `CLEAR_DENIAL`                               |                                                   | unchanged                    | clear `denyUntil`                                                                                                                                                                                                                                                                             |
| active                                 | `EVICT`                                      | not a candidate after the grace window, or budget | `evicted`                    | drop the attempt; Evict                                                                                                                                                                                                                                                                       |
| `evicted`                              | `SUBSCRIBE`                                  | candidate                                         | `subscribing`                | as `not_subscribed`                                                                                                                                                                                                                                                                           |
| `revoked`                              | `SUBSCRIBE`                                  | `denyUntil` passed                                | `subscribing`                | `tombstoned` stays until an authorized head                                                                                                                                                                                                                                                   |
| `subscribing`                          | `HEAD(a=1)` with `tombstoned`                | `h[i] !== null`                                   | as the `subscribing` rows    | first clear `tombstoned` and persist the clearing in `scopeTombstones`                                                                                                                                                                                                                        |
| `revoked`                              | `LATE_COMMIT`                                | `tombstoned`                                      | `revoked`                    | the commit gate drops the write                                                                                                                                                                                                                                                               |
| any                                    | `DEMOTED`                                    | the window lost the host role                     | see effects                  | drop every attempt, `seen` and pending request; the entries now follow the host's replicated `scopeMachine`. A solo window without the lock also drops its in-memory scope rows (5.5)                                                                                                         |
| active or candidate                    | `PROMOTED`                                   | the window became the elected host                | `subscribing`                | after the promotion steps of 6.5; the next `HEAD(a=1)` decides. `evicted`, `revoked` and `not_subscribed` entries do not change                                                                                                                                                               |
| any                                    | `HYDRATED_FROM_DISK`                         | boot                                              | see effects                  | tombstoned entries stay `revoked` with their `denyUntil`; other persisted scopes go to `not_subscribed` with their cursor, and `SUBSCRIBE` follows for candidates; attempts are never restored                                                                                                |
| any                                    | `LEGACY_TEAM_CURSOR_FOUND`                   | `synclog:v1:team:<id>`                            | unchanged                    | delete the key                                                                                                                                                                                                                                                                                |
| any                                    | `SIGN_OUT` or account switch                 |                                                   | `not_subscribed`             | epoch + 1, counter 0; clear every entry, cursor, row, deferral and mark                                                                                                                                                                                                                       |

- `AUTH_RESTORED` fires when a heads chunk goes from `a=0` to `a=1`, when the Convex client reports `isAuthenticated` true after false, and when the page becomes visible while any entry has `authWait`. It does not depend on a head change.
- **Revoke**:
  - purge the scope's parent and detail rows, its `chatReactions` and `chatThreadSummaries`, open details and protected rows included, except rows that another subscribed scope claims (6.4; a departed team member keeps the rows they own or are assigned, which their `user:` scope serves);
  - set `tombstoned`; clear the cursor and `syncLogScopeStamps`; remove the scope from `active` and its chunk; set `denyUntil`;
  - persist the tombstone; publish `scopeRemoval` with `reason: "revoked"` (6.5).
- **Evict**:
  - remove the clean rows of the scope that no other subscribed scope claims (6.4);
  - defer the protected rows and the rows held by an open page (6.3, 7);
  - clear the cursor and `syncLogScopeStamps`; persist; publish `scopeRemoval` with `reason: "evicted"`.

Eviction and revocation never touch `lastLogApply` (6.1).

### 5.4 Failures, backoff and the breaker

A failure is a thrown query error, a timeout (30 s), a byIds failure, a fourth byIds conflict, `busy`, or a range read without progress. `unauthenticated` is not a failure. Backoff: 1, 2, 4, 8, 16 s with 20% jitter. The fifth consecutive failure opens the breaker.

### 5.5 Roles

- Scope machines that persist run only on the elected host (`holdsLock === true`), as shared detail writes already do (`canWriteSharedDocDetails`).
- A solo window without the lock (a palette or people window alone, or any window inside the 8 s solo fallback) runs scope machines in memory only. It writes nothing to disk, publishes nothing, and on `DEMOTED` drops its scope state and its in-memory scope rows. There is no commit lock and no comparison of attempts across windows.

## 6. Removal, persistence, replication and protection

### 6.1 Writes from different scopes

- `logApplySeq` is a window counter. `lastLogApply: Map<rowKey, number>` is memory only: at most 10,000 entries, the least recently written dropped first, cleared at sign-out.
- The counter grows, and `lastLogApply[row]` records it, on:
  - every applied log action for the row id, a `delete` of a row that the window does not hold included;
  - every commit of server data for the row (snapshot page, settle, byIds result).
- Eviction, revocation, a solo window's drop and a page close are local drops of server data that the window had. They are not newer server truth, so they never advance `lastLogApply`.
- An attempt records `startSeq`. A snapshot page upsert of a row with `lastLogApply[row] > startSeq` is not applied; the row goes into the byIds read of the settle (2.4) instead.
- A dropped `lastLogApply` entry counts as 0. That can only cause a missed re-read of an older write; the next log action for the row corrects it.

Model: `ScopeOverlap.tla`. The model found both halves of this rule: an answer must be read again, not skipped; and a delete of a row the window does not hold must still record, or an older answer brings the row back.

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
  - Dexie: `writeScopeCommit` opens one `rw` transaction over the affected tables, `db.meta` and `db.dispatchOutbox`. Inside it, the delete re-check reads `db.dispatchOutbox` and keeps (with a deferral) every row that an outbox entry protects. Then it writes the rows, the scope records, and the deletes. It removes the written and deleted ids from the liveness lane's held rows (`livenessRows`) and updates `lastPersisted` in the same step, so a later liveness flush cannot write an older copy back.
  - SQLite: the same, in one `transact` call over the same tables (the outbox table is in the same file).
  - Native: a single-window cache with no transactions. It reads the outbox, writes the rows and their deletes, and writes the cursor record only after those writes resolve, so a crash leaves the cursor behind its rows, which the log repairs.
- **One writer.** Only the elected host writes these (5.5).

Model: `ScopeReplica.tla`, configurations `scope-replica-no-persist-prune` and `scope-replica-no-disk-outbox-check`.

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
- `platform/packages/engine/src/middleware.ts` tracks peer entries by `id` in `activeOutboxRowsById`, next to its own: `_trackOutboxEntry(id, rowKeys)` and `_untrackOutboxEntry(id)`. A retire untracks by `id`, so two entries that touch one row are counted apart. These changes follow the vendored-package steps in `CLAUDE.md`.
- Each window reconciles `activeOutboxRowsById` against `loadOutbox()` when it becomes visible and when it is promoted (`_reconcileOutbox(entries)`), which repairs a missed message.
- The disk delete re-checks the outbox inside its transaction (6.2). That closes the race between an enqueue and its message: memory may briefly miss a peer's protection, but the disk never deletes a protected row.

**Deferred removals.** A removal that hits a protected row, or a row held by an open page (7), is deferred:

- **Storage.** `deferredRemovals: Map<rowKey, { scope, reason, cursor }>` is a per-window slice classified `local`, persisted by the host in the `scopeDeferredRemovals` record. It is never a field on the row.
- **Release.** A new engine hook `_setProtectionReleased(callback)` calls back with the row keys whose protection may have cleared. It fires:
  - after `releaseRefusedLocks` (`middleware.ts:1292-1351`) and `applyReceiptRejection` (`:1359-1404`);
  - in `retireOutboxEntry` (`:1217-1236`);
  - on `_untrackOutboxEntry` (a peer's retire);
  - when the store removes a `pending` lock;
  - after `_reconcileOutbox`.

  The callback runs `applyDeferredRemovals(keys)`: a deferred row with no remaining protection and no open page is removed, persisted (6.2) and published (6.5).

- **Sweep.** `_setProtectionReady(callback)` fires when `_isOutboxProtectionReady()` turns true and runs `applyDeferredRemovals` over every deferral.
- **Cancel.** An upsert of a deferred row clears its deferral.
- **Persistence of a follower's write.** A follower's write reaches the disk when the host applies the follower's `mut` and persists it, as today. A row the host no longer holds is persisted with a deferral.

Model: `ScopeReplica.tla`: `knows` is a window's view of the shared outbox, `EnqueueSeen` the enqueue message, `DiskProt` the in-transaction re-check, `Ack` the retire, and `Reload` and `FollowerReload` reseed from the outbox. Configurations: `scope-replica-no-dirty-protect`, `scope-replica-no-follower-protect`, and `scope-replica-no-disk-outbox-check` (a follower's unsent row is deleted from disk, and the follower loses it on reload).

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

Model: `ScopeOverlap.tla` covers S1 and S2 (followed) and S3 (never followed), asynchronous settle and byIds reads, and `Leave` (eviction or revocation) while the other scope claims the row. Configurations: `scope-overlap-no-prune-byids`, `scope-overlap-no-delete-byids`, `scope-overlap-no-fresh-byids` and `scope-overlap-no-reread`.

### 6.5 `scopeRemoval` replication and promotion

`ReplicationUpdate` in `platform/packages/engine/src/replication.ts` gets a second `kind`:

```ts
{ key: string; kind: "scopeRemoval"; ids: string[]; scope: string;
  reason: "deleted" | "moved" | "evicted" | "revoked"; cursor: number | null }
```

- **Publish.** After its disk transaction, the host calls `host.publish([...scopeRemovals])`, then `host.tee` sends the commit's other patches, with the removed ids stripped by the same exclusion that `withoutEvictionPatches` uses. The host publishes a removal also for a row it keeps under a deferral.
- **Snapshot.** `sendSnapshot` gets an option `omit(key, id)`; the host passes its deferred rows and sends one `scopeRemoval` per key for them after the chunks.
- **Follower apply.** `_applyScopeRemovals(update)` removes each id unless it is protected (6.3; the checks of `computePurgeSet` in web `store/scope-subscription-candidates.ts`) or held by an open page (7), in which case it records a follower deferral. `reason: "revoked"` ignores protections and drops open pages.
- **Promotion.** `becomeElectedHost` (`apps/web/store/sync-replication.ts:703-726`) runs these steps in this order. It starts the host (`promoteToHost`), calls `persistSkipped`, and sends `PROMOTED` only after they resolve:
  1. read `scopeTombstones` and apply each tombstone to the store (purge);
  2. read every scope cursor record, `scopeDeferredRemovals`, and the rows of the scope-scoped collections from disk;
  3. merge them into the store. A row that this window's own `pending` locks or open page hold stays in memory; when the disk lacks it, it gets a deferral, and that row (only that row) is written to disk with its deferral. No other row is written. "Replays its own unsent writes" means two things: the outbox entries go on to the server as usual, and the `pending` locks keep the window's optimistic fields through this merge;
  4. `_reconcileOutbox(await loadOutbox())`;
  5. never write a scope cursor lower than the one read in step 2.

  `persistSkipped` leaves out the scope-scoped collections and the scope records, which step 2 adopted from disk.

- A host reload of a revoked scope publishes the revocation again.

Model: `Failover` in `ScopeReplica.tla`, configuration `scope-replica-no-promote-tombstone`.

## 7. Open rows that leave the store

- **The mark and the kept row.** They live in one per-window collection, `removedRows: Record<rowKey, { mark: "probing" | "deleted" | "moved"; movedTo?: string; row: object }>`:
  - it is registered in `clientSyncRegistry.ts` with `perWindow: true` persistence, so a follower persists it too;
  - it is classified `local` for replication, so it never reaches a window that does not have the page open;
  - `row` is the parent list row as the window last held it.
- **Removal of an open page's row.** When a removal with reason `deleted` or `moved` hits a row whose page is open on the window:
  - the parent row leaves its shared collection as usual, so lists and direct readers of `plans` and `projects` never see it;
  - the window copies the row into `removedRows` with `mark: "probing"`, and sends one single-id byIds probe;
  - returned: `moved`, with `movedTo` and an "Open in new location" action that opens the row's canonical page; omitted: `deleted`;
  - an answer applies only while the mark is still `probing` (model configuration `scope-replica-no-probe-fence`).
- **Reading.** The open page reads `docs[id] ?? removedRows["docs:" + id].row`, and the same for tasks, plans and projects. Detail rows (`docDetails`, `taskComments`) stay as they are: a live detail query keeps writing them, and no mark lives on them.
- **Eviction and revocation.** Eviction never marks and never probes: a row that an open page holds stays in its collection with a deferral (6.3) until the page closes. Revocation drops the open page and any `removedRows` entry of the scope.
- **Closing.** Closing the page deletes its `removedRows` entry and applies a deferral that only the open page held. An upsert of the row deletes the entry (the row is back).
- **Boot.** Hydration keeps a `removedRows` entry only when this window's restored view has that row's page open, and drops every other entry.
- **Read-only.** The engine middleware (`platform/packages/engine/src/middleware.ts`) gets a write guard, `_setWriteGuard((patches) => string | null)`. It runs after an `action()` draft and before its commit. The store's guard rejects a patch whose `[key, id]` has a `removedRows` entry, and also a patch to the paired detail key (`docDetails` ↔ `docs`, `taskComments` ↔ `tasks`). A rejection discards the draft and throws `RowRemovedError`. `sync()` writes are not checked.
- **Writers.** Every writer of `removedRows` is a function in one module, web `store/removed-rows.ts`: `markRemoved`, `applyProbeAnswer`, `closeRemoved`, `clearOnUpsert`, `dropForScope`, `dropAtBoot`. The source guard allows only that module (9).

Model: `DetailStep`, `ProbeServe` and `ProbeReply` in `ScopeReplica.tla`, rule `DetailHonest`.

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

The current reply is 88 bytes for one `user:` scope at position 1 (trace 9). The new one is 25 bytes at position 1 and 42 bytes at position 1,000,000,000 with floor 999,000,000. The 96-byte budget in `apps/web/perf/sync-budgets.ts` stays.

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
   - the boot merge in `inbox-hydration.ts`, which sends `HYDRATED_FROM_DISK`;
   - the view functions for `viewScopes` and `peerViews`.

## 10. Census of scope state writers

Paths starting with `web/` are relative to `apps/` on the cutover branch.

| Site                                                                                     | Key                                                           | How                                 | Role     | Disposition                                                                                                                                |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ----------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `web/store/slices/scope-subscription-machine.ts:626-683`                                 | `scopeMachine`, `syncMeta` cursor                             | assign, replace                     | host     | executor; keep                                                                                                                             |
| `web/store/slices/scope-subscription-machine.ts:410-418`                                 | cursor, `syncLogScopeStamps`                                  | `delete`                            | host     | executor; keep                                                                                                                             |
| `web/store/slices/scope-subscription-machine.ts:501-576,726-744`                         | `scopeSubscriptions`, `scopeRevocations`, `denied`, `pending` | assign, `delete`                    | host     | executor; `scopeRevocations` and `denied` become selectors (5.1)                                                                           |
| `web/store/slices/scope-subscription-slice.ts:133`                                       | `scopeSubscriptions`                                          | `= result.state`                    | host     | move: the reconcile sends `SUBSCRIBE` and `EVICT` only                                                                                     |
| `web/store/slices/scope-subscription-slice.ts:183-187,478-484`                           | rows                                                          | purge outside an event              | host     | delete; eviction runs only from `EVICT`                                                                                                    |
| `web/store/slices/scope-subscription-slice.ts:41,92,621-643`                             | `scopeRevocations`, `pending`                                 | assign                              | both     | delete the stored copy                                                                                                                     |
| `web/store/slices/scope-subscription-slice.ts:406,422,705-717`                           | `scopeViewTargets`, `peerViews`                               | assign, spread                      | both     | allowed (view inputs)                                                                                                                      |
| `web/store/slices/scope-subscription-slice.ts:720-749`                                   | `pending`; `purgeTeamScopeRows`                               | `delete`                            | none     | delete (no production caller)                                                                                                              |
| `web/store/scope-subscription-candidates.ts:480-485`                                     | none (reader)                                                 | `isProtectedChatState`              | both     | drop `sync_local_only` (6.3)                                                                                                               |
| `web/store/inboxStore.ts:12736-12769`, `:11153-11157`                                    | `syncMeta`                                                    | `recordSyncMeta`, `clearSyncMeta`   | host     | keep; reject `synclog:` keys                                                                                                               |
| `web/store/inboxStore.ts:10142-10174`                                                    | rows                                                          | `_applyReplicatedRemovals`          | follower | keep for plain removes; scope removals use `_applyScopeRemovals` (6.5)                                                                     |
| `web/store/inboxStore.ts:14220-14225`                                                    | `syncLogScopeStamps`                                          | raw `set()`                         | host     | move into the executor                                                                                                                     |
| `web/store/inboxStore.ts:14789`                                                          | every key                                                     | `setState(reset)`                   | both     | keep; `SIGN_OUT` runs first                                                                                                                |
| `web/store/sync-replication.ts:447-479`                                                  | whole `syncMeta`                                              | `syncTable("syncMeta", singleton)`  | follower | keep as the replicated commit                                                                                                              |
| `web/store/sync-replication.ts:651-726`                                                  | role, IDB writer, host start, `persistSkipped`                | solo fallback, demotion, promotion  | both     | change: scope machines persist only with `holdsLock`; promotion steps before host start (6.5)                                              |
| `web/store/sync-replication.ts:711-719`                                                  | tee                                                           | `withoutEvictionPatches`            | host     | strip and publish scope removals (6.5)                                                                                                     |
| `web/store/storage-transport.ts:140-152`                                                 | follower persistence                                          | `perWindow` keys                    | follower | keep; `removedRows` is `perWindow` (7)                                                                                                     |
| `web/store/inbox-hydration.ts:398`                                                       | `syncMeta` and more                                           | `setState(updates)`                 | both     | keep; read scope records; send `HYDRATED_FROM_DISK`; drop stale `removedRows`                                                              |
| `web/store/idb-collection-diff.ts:40-126`                                                | disk delete gate                                              | `deleteAllowed`                     | host     | delete ledger (6.2)                                                                                                                        |
| `web/store/persistence/collection-writer.ts:81-232`                                      | Dexie rows                                                    | per-table transactions              | host     | `writeScopeCommit` behind `withScopeCommit` (6.2)                                                                                          |
| `web/store/persistence/idb-liveness-lane.ts:165-263`                                     | `syncMeta` blob, `livenessRows`                               | delayed flush                       | host     | leave out `synclog:v1:*`; drop ids that a scope commit wrote or deleted (6.2)                                                              |
| `web/store/persistence/sqlite/collections.ts:94-216`                                     | SQLite rows and meta                                          | one transaction                     | host     | delete ledger; scope records; outbox re-check (6.2)                                                                                        |
| `web/store/idb-cache.native.ts:254-319,1157`                                             | native rows and meta                                          | no transaction                      | host     | delete ledger; rows before cursor; `cacheSchemaVersion` (3.5)                                                                              |
| `web/store/persistence/db.ts:46`, `web/store/persistence/sqlite/schema.ts:17-30`         | cache versions                                                | constants, open                     | both     | clear on version change (3.5)                                                                                                              |
| `web/store/persistence/outbox.ts:19-62`                                                  | shared outbox                                                 | put, delete                         | all      | post on `codecast-outbox-v1:<principalId>` (6.3)                                                                                           |
| `web/store/scope-row-home.ts:1-60`                                                       | none (reader)                                                 | `rowHomeScope`                      | both     | replaced by the client adapter of `scopesForEntity` (6.4)                                                                                  |
| `web/store/clientSyncRegistry.chat.ts`, `web/store/clientSyncRegistry.ts:2574-2625`      | registry                                                      | entries                             | both     | register `chatThreadSummaries` and `removedRows` (4.4, 7)                                                                                  |
| `platform/packages/engine/src/replication.ts:20-45`                                      | `ReplicationUpdate`                                           | type                                | both     | `scopeRemoval` (6.5)                                                                                                                       |
| `platform/packages/engine/src/replicationRuntime.ts:110-183`                             | `sendSnapshot`                                                | snapshot                            | host     | `omit` option (6.5)                                                                                                                        |
| `platform/packages/engine/src/middleware.ts:1217-1404,2422-2480,2631-2645`               | protections, drafts                                           | hooks                               | all      | `_setProtectionReleased`, `_setProtectionReady`, `_trackOutboxEntry`, `_untrackOutboxEntry`, `_reconcileOutbox`, `_setWriteGuard` (6.3, 7) |
| `web/scripts/inbox-log-probe.ts:52`, `web/scripts/sync-probe.ts:91-93`                   | cursor                                                        | `recordSyncMeta(scopeMetaKey(...))` | probe    | go through `transitionScope`                                                                                                               |
| `web/hooks/use-sync-change-feed.ts:165-214`                                              | rows                                                          | byIds omission plants an exclude    | host     | ledger, no exclude (2.4)                                                                                                                   |
| `apps/server/convex/lib/chatRows.ts:13-18`, `apps/server/convex/lib/taskComments.ts:111` | `home_scope`, task fields                                     | manual stamps                       | server   | delete; the interceptor writes them (3.1)                                                                                                  |

## 11. Observed traces

`apps/server/convex/interest-scope-sync.trace.test.ts` runs the real Convex handlers with `convex-test`. The fixture has a team with an owner and a teammate, an outsider, two projects, 6 tasks, 130 docs and 5 plans in the main project, a task in the other project, a personal task, a team doc without a project, a teammate's task, and a channel. The drain runs only when the test calls `syncOutbox.drain`. The keyset and settle readers in the test are references for 2.3 to 2.5.

| #   | Test                                                   | What it shows                                                                                                                  |
| --- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| 1   | a save opens an outbox slot at position 0              | the head moves only when the drain runs                                                                                        |
| 2   | a task moved between keyset pages                      | the pages keep a task that moved out and miss one that moved in; the paged settle with pending slots is exact before the drain |
| 3   | a doc deleted after its page                           | 11 keyset pages keep the deleted doc; the settle read removes it                                                               |
| 4   | keyset pages that close at a byte cap                  | the cap is checked before a row is added; every doc once, no page above the cap                                                |
| 5   | the settle read projects actions and pending slots     | with cargo on: the owner gets upserts with cargo; an outsider gets deletes without cargo                                       |
| 6   | the user scope log holds owned rows and assigned tasks | the `user:` log and the owned and assignee reads agree                                                                         |
| 7   | a team row without a project fans to its dir scope     | the `dir:` log and keyset read agree; `projects` carry no `home_scope` today                                                   |
| 8   | chat messages never reach the change log               | 9 messages and no actions, slots or head for the channel                                                                       |
| 9   | the heads reply grows with the digits of its positions | 88 bytes for one `user:` scope at position 1; each digit adds one byte                                                         |

Run: `cd apps/server && bun test convex/interest-scope-sync.trace.test.ts`.

## 12. TLA+ models

Three models compose: `ScopeReplica` and `ScopeOverlap` take a settle as one exact step, which `ScopeSync` proves (`RefillExact`).

- **`tests/models/ScopeSync.tla`**: the refill protocol of one scope:
  - moves, deletes, the late drain, retention, revocation and restoration;
  - cold starts at `floor = 0` and `floor > 0`;
  - head pushes and `latestHead`;
  - snapshot, settle and range reads;
  - replies fenced by attempt and account epoch;
  - `unauthenticated` replies that park until `AuthRestored`;
  - host changes that never read the server floor;
  - sign-out, eviction, the breaker, and liveness under weak fairness.
- **`tests/models/ScopeReplica.tla`**: the stores of one scope across two windows and the disk:
  - exact host commits, persisted and replicated;
  - per-window knowledge of the shared outbox and the enqueue message;
  - the disk delete's outbox re-check;
  - deferrals released on every window at retire;
  - host and follower reloads that take row data only from disk;
  - promotion that applies tombstones and merges the disk without writing;
  - revocation purges;
  - eviction that keeps an open row without a mark or probe;
  - the asynchronous probe with its fence.
- **`tests/models/ScopeOverlap.tla`**: one row in S1 and S2 (followed) and S3 (never followed): moves, deletes, retention, log applies, asynchronous settle and byIds reads, re-read on conflict, and eviction or revocation while the other scope claims the row.

Budgets: `ScopeSync` 3 (liveness 2, liveness mutations 1), `ScopeReplica` 5, `ScopeOverlap` 4. Each configuration runs in about 10 s or less locally.

| Configuration                            | Guard removed                                                                 | Result                                                                                                      |
| ---------------------------------------- | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `scope-sync`                             | none                                                                          | `RefillExact`, `LiveExact`, `NoCrossAccount`, `RevokedGone` hold                                            |
| `scope-sync-liveness`                    | none                                                                          | `Converges` holds                                                                                           |
| `scope-sync-no-attempt-fence`            | accept a reply of an earlier attempt                                          | `RefillExact` fails                                                                                         |
| `scope-sync-no-pending-in-settle`        | last settle call without pending slots                                        | `RefillExact` fails                                                                                         |
| `scope-sync-no-floor-restart`            | settle on after the floor passed the anchor                                   | `RefillExact` fails                                                                                         |
| `scope-sync-no-epoch-fence`              | accept a reply of the previous account                                        | `NoCrossAccount` fails                                                                                      |
| `scope-sync-no-latest-head`              | drop head pushes while a read is in flight                                    | `Converges` fails                                                                                           |
| `scope-sync-no-auth-reissue`             | wait for a head push instead of `AUTH_RESTORED`                               | `Converges` fails: the parked request is never sent                                                         |
| `scope-sync-no-breaker-cooldown`         | the breaker never closes                                                      | `Converges` fails                                                                                           |
| `scope-replica`                          | none                                                                          | `LiveExact`, `FollowerSynced`, `NoLostLocalWrites`, `DetailHonest`, `RevokedGone`, `DeferralJustified` hold |
| `scope-replica-no-persist-prune`         | prune kept on disk                                                            | `LiveExact` fails after a reload                                                                            |
| `scope-replica-no-replicate-removal`     | prune not replicated                                                          | `FollowerSynced` fails                                                                                      |
| `scope-replica-no-follower-protect`      | the follower removes a protected row                                          | `NoLostLocalWrites` fails                                                                                   |
| `scope-replica-no-dirty-protect`         | the host removes a protected row                                              | `NoLostLocalWrites` fails                                                                                   |
| `scope-replica-no-disk-outbox-check`     | the disk delete trusts the window's view of the outbox                        | `NoLostLocalWrites` fails after a follower reload                                                           |
| `scope-replica-no-probe-fence`           | a probe answer applies after the page closed or the row came back             | `DetailHonest` fails                                                                                        |
| `scope-replica-no-follower-pinned-purge` | a follower with the page open keeps it when the replicated revocation arrives | `RevokedGone` fails                                                                                         |
| `scope-replica-no-promote-tombstone`     | a promoted window serves before applying the tombstone                        | `RevokedGone` fails                                                                                         |
| `scope-overlap`                          | none                                                                          | `OverlapExact` holds                                                                                        |
| `scope-overlap-no-prune-byids`           | a prune skips a row another scope claims                                      | `OverlapExact` fails: a deleted row survives both settles                                                   |
| `scope-overlap-no-delete-byids`          | a log delete removes directly                                                 | `OverlapExact` fails: a moved row is lost                                                                   |
| `scope-overlap-no-fresh-byids`           | an answer overrides a newer write                                             | `OverlapExact` fails                                                                                        |
| `scope-overlap-no-reread`                | a conflicting answer is skipped, not read again                               | `OverlapExact` fails: an older log write stands, then an eviction loses the row                             |

Run: `JAVA_HOME=/opt/homebrew/opt/openjdk bun tests/models/run-models.ts`.

## 13. Coverage for each cell

| Cell                                                                 | Coverage                                                                                                                     |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 2.1, 2.5, 2.6 cursor, empty calls at the scan limit, `extra` limits  | Traces 3, 4; unit with 1,200 out-of-window conversations and equal keys                                                      |
| 2.2 exact composition                                                | `RefillExact` and 3 mutations; traces 2, 3                                                                                   |
| 2.3 projection, pending slots, `parent_id`, co-owners                | Trace 5; unit for channel slots and for an access-stripped conversation with `scope_removed`                                 |
| 2.4 re-read on conflict, no exclude                                  | `ScopeOverlap`, `no-fresh-byids`, `no-reread`; unit for the ledger and the three-read limit                                  |
| 3.1 interceptor as single writer, `TRACKED`                          | Unit per table (including slackSync direct patches); `functions.guard.test.ts`                                               |
| 3.2 coverage, admission, collection mapping, de-duplication          | Trace 6; unit for conversations and a self-assigned task                                                                     |
| 3.3 row shapes                                                       | Unit: snapshot row deep-equals the byIds row                                                                                 |
| 3.4 windows                                                          | Unit: window edges; 501 timeline rows; `replyAsAnchor`; a 600-reply thread; scrollback with an open thread                   |
| 3.5 cache reset                                                      | Unit per engine: a cache at the old version keeps only the outbox and owner after open                                       |
| 4.1 channel access                                                   | Unit for every row of the table; `canAccessChannel` makes one membership lookup                                              |
| 4.3, 4.4 admitted gating, reactions, thread replies, byIds endpoints | Trace 8 (today); unit after the change                                                                                       |
| 5.3 `HEAD` in every state                                            | `HeadPush`; `no-latest-head`                                                                                                 |
| 5.3 `AUTH_RESTORED`                                                  | `AuthRestored`; `no-auth-reissue`                                                                                            |
| 5.3 cold start at `floor = 0`                                        | `ScopeSync` `Init` with `floor \in {0, 2}`                                                                                   |
| 5.3 paging, settle, range, stale replies, breaker                    | `RequestPage`, `RequestSettle`, `RequestRange`, `Receive`, `Fresh`, `Failed`, `Cooldown`; their mutations                    |
| 5.3 `teamId`, `SCOPE_REMOVED`, `CLEAR_DENIAL`, tombstone clearing    | Unit on `transitionScopeState`, including `dir:T` revoked before `project:P`                                                 |
| 5.3 `DEMOTED`, `PROMOTED`, `HYDRATED_FROM_DISK`                      | `HostChange`; `Failover`, `Reload`, `FollowerReload`; unit for tombstones at boot                                            |
| 5.5 solo windows in memory                                           | Unit with an ineligible solo window                                                                                          |
| 6.1 sequence rules                                                   | `ScopeOverlap`                                                                                                               |
| 6.2 ledger, records, one transaction, liveness lane                  | `no-persist-prune`, `no-disk-outbox-check`; mount tests on Dexie and SQLite, including a liveness flush after a scope delete |
| 6.3 outbox protocol                                                  | `EnqueueSeen`, `Ack`, `knows`; unit for the channel messages, reconcile and each release hook                                |
| 6.4 `scopesForEntity` and adapters                                   | `ScopeOverlap`; unit comparing the server adapter with `scopesForChange` on a fixture of every entity                        |
| 6.5 `scopeRemoval`, promotion order                                  | `FollowerApply`, `Failover`; `no-replicate-removal`, `no-promote-tombstone`; unit for the promotion sequence                 |
| 7 `removedRows`, probe, write guard, boot                            | `DetailStep`, `ProbeReply`; `no-probe-fence`; mount test for `RowRemovedError` on the parent and the paired detail           |
| 8 aligned heads                                                      | `bun apps/web/perf/sync-budgets.ts`; trace 9                                                                                 |
| 9 source guard                                                       | the guard test with a fixture for each pattern                                                                               |

## 14. Open questions

None blocks the build. The two choices from the third review are applied as decided: `@codecast/sync-scopes` exports `scopesForEntity` with server and client adapters (6.4), and the outbox watch is a dedicated channel plus a reconcile on visibility and promotion (6.3).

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
