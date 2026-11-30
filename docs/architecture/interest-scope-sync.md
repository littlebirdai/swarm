# Interest-Scope Sync

Interest-scope sync replaces the team-wide fan-out with one change log per scope. The web client follows a set of scopes: `user:<id>`, `dir:<team>`, `project:<id>` and `channel:<id>`. For each scope it keeps a cursor into the server change log (`sync_actions`, with one head row per scope in `sync_heads`). It evicts scopes that it no longer shows. A scope without a cursor, or whose cursor is below the log floor, is refilled from a paged snapshot (`syncLog.scopeSnapshot`), settled against the log (`syncLog.scopeSettle`), and the client replaces the rows that it holds for that scope.

This document is the specification for the build pass. Section 15 maps every finding of the third review to the section that resolves it.

Paths that start with `apps/`, `packages/` or `platform/` name files on this branch. Section 10 also names files that the later pull requests in this stack add; those paths start with `web/` and are relative to `apps/` at the tip of the stack (branch `feat/interest-scope-cutover`, whose code is the same as at commit 858666c0c; only this document and the models changed since).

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
15. Resolution of the third review

## 1. Facts the design depends on

| Fact                                                                                                                                                                                                                                                                           | Source                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every mutation from `apps/server/convex/functions.ts` sends its sync actions through `sync_outbox`. A new slot has `position: 0`; the drain assigns the position about 25 ms later, or later under lag.                                                                        | `apps/server/convex/syncOutboxWriter.ts:30-117`, `apps/server/convex/syncOutbox.ts:17-85`; trace 1                                                                           |
| The drain allocates the next head position, so a write committed after a head read gets a higher position than that read.                                                                                                                                                      | `apps/server/convex/syncLog.ts:406-438`                                                                                                                                      |
| Each entity has at most one action row for each scope. A new write moves that row to the new position and merges the cargo.                                                                                                                                                    | `apps/server/convex/syncLog.ts:458-570`                                                                                                                                      |
| A co-owner removal strips the cargo and access of the pending conversation slot and emits `session_owner` / `session-owner:<conversationId>` / `scope_removed` in the former owner's `user:` scope. Adding a co-owner emits a thin conversation `upsert`, never `scope_added`. | `apps/server/convex/changeLog.ts:233-253,627-683`                                                                                                                            |
| `getRange` deletes go through the authorized byIds read before the client removes a row; a row that byIds omits gets a durable `exclude` today.                                                                                                                                | `apps/web/hooks/use-sync-change-feed.ts:165-214,335-341`                                                                                                                     |
| `getRange` returns `{ actions: [], nextFrom: from, hasMore: false }` with no auth flag when there is no user.                                                                                                                                                                  | `apps/server/convex/syncLog.ts:744-746`                                                                                                                                      |
| `chat_messages` is not in the change log; a channel scope has no actions and head 0.                                                                                                                                                                                           | `apps/server/convex/changeLog.ts:109-125`; trace 8                                                                                                                           |
| `chat.listMessages` returns roots and broadcast replies by `created_at`, keeping `!isSilentAgentRow(r) \|\| isClosedAgentPlaceholder(r)`. `replyAsAnchor` moves an older row's `created_at` to now.                                                                            | `apps/server/convex/chat.ts:891-964,6139-6162`, `packages/chat/src/agent.ts:31-50`                                                                                           |
| Private and DM channels store `workspace: "restricted:<channelId>"`, which names no team. `canAccessChannel` and `canReadSyncScope` read `channel.team_id`.                                                                                                                    | `apps/server/convex/chat.ts:1580,1934`, `apps/server/convex/chatAccess.ts:85-175`, `apps/server/convex/lib/interestScopes.ts:56-90`                                          |
| No table has an index on `home_scope`; `projects` has no `home_scope`.                                                                                                                                                                                                         | `apps/server/convex/schema/*.tables.ts`; trace 7                                                                                                                             |
| A docs page that loads more than 12 full documents runs out of memory. Convex `.paginate()` loads every `numItems` row and returns one cursor after the last one.                                                                                                              | `apps/server/convex/docs.ts:1434-1450`; trace 4 shows the keyset alternative                                                                                                 |
| byIds rows are enriched: tasks by `enrichTasks`, docs by author and plan joins, plans by `enrichPlansWithLiveness`. Task comments are `review_comments` rows written by `insertTaskComment`, which stamps `last_comment_at`.                                                   | `apps/server/convex/lib/taskEnrich.ts:150-220`, `apps/server/convex/docs.ts:1280-1360`, `apps/server/convex/plans.ts:1893-1930`, `apps/server/convex/lib/taskComments.ts:80` |
| `inboxShelves.getInboxSessionsByIds` admits a conversation when the caller runs it or has a `session_owners` row, and its status is `active` or `completed`.                                                                                                                   | `apps/server/convex/inboxShelves.ts:484-520`                                                                                                                                 |
| A disk delete passes only through `deleteAllowed`: an exclude, a non-Convex id, or a whole-collection snapshot drop.                                                                                                                                                           | `apps/web/store/idb-collection-diff.ts:40-126`                                                                                                                               |
| Dexie writes each collection in its own transaction. `syncMeta` is one row in `db.meta`, written by the liveness lane up to 60 s later from a state captured earlier.                                                                                                          | `apps/web/store/persistence/collection-writer.ts:81-232`, `apps/web/store/persistence/idb-liveness-lane.ts:165-263`                                                          |
| The dispatch outbox is one Dexie table per origin and account (`db.dispatchOutbox`); every window enqueues into it and loads all of it.                                                                                                                                        | `apps/web/store/persistence/outbox.ts:30-62`                                                                                                                                 |
| A solo window runs as host without the Web Lock until a snapshot demotes it. Shared detail writes already require `holdsLock === true`.                                                                                                                                        | `apps/web/store/sync-replication.ts:105-110,651-695`                                                                                                                         |
| No engine hook fires when a protection clears.                                                                                                                                                                                                                                 | `platform/packages/engine/src/middleware.ts:1217-1404,2422-2480`                                                                                                             |
| The heads reply on this branch is 88 bytes for one `user:` scope at position 1. Each digit adds a byte.                                                                                                                                                                        | trace 9                                                                                                                                                                      |

## 2. Server snapshot and settle read

### 2.1 Interface

```ts
type SnapshotCursor = {
  t: number;         // index of the table in the scope kind's table list
  c: number;         // key of the last row returned from table t (_creationTime,
                     // or created_at for the channel timeline)
  s: string[];       // ids already returned with key === c
  n: number;         // rows returned so far from a windowed table (channel)
  w: number | null;  // window floor, fixed when known (section 3.4)
};

syncLog.scopeSnapshot({
  scope_key: string,
  v: number,          // SNAPSHOT_PROTOCOL the client knows
  attempt: string,    // echoed in every reply
  after: SnapshotCursor | null,
}) => SnapshotReply

type SnapshotReply =
  | { status: "ok"; v: number; attempt: string;
      snapshotPosition?: number;      // page 0 only: head read in this transaction
      pages: { table: SnapshotTable; rows: Row[]; extra?: ChatExtra }[];
      windowFloor: number | null;     // conversations and channel windows
      next: SnapshotCursor | null;
      done: boolean }
  | { status: "revoked" | "unauthenticated"; attempt: string }
  | { status: "restart"; v: number; attempt: string };

type SnapshotTable = "projects" | "tasks" | "docs" | "plans" | "assigned_tasks"
                   | "conversations" | "session_owners" | "chat_timeline";

syncLog.scopeSettle({
  scope_key: string, v: number, attempt: string,
  anchor: number,     // snapshotPosition of page 0
  from: number,       // anchor on the first call, then nextFrom
}) => SettleReply

type SettleReply =
  | { status: "ok"; v: number; attempt: string;
      actions: RangeAction[]; nextFrom: number; last: false }
  | { status: "ok"; v: number; attempt: string;
      actions: RangeAction[]; nextFrom: number; last: true;
      pending: PendingSlot[];          // 2.3
      lifecycle: LifecycleSlot[];      // 2.3
      head: number }
  | { status: "resync" | "busy" | "revoked" | "unauthenticated"; attempt: string }
  | { status: "restart"; v: number; attempt: string };
```

- One `scopeSnapshot` call fills its page budget (2.6) across tables: when a table ends inside a call, the call continues with the next table, and `pages` holds one entry for each table it read. A table that is empty adds no entry. A scope with no rows returns `{ pages: [], done: true, next: null }` in one call.
- `scopeSnapshot` checks `canReadSyncScope` on every call and returns `restart` when `v` is not `SNAPSHOT_PROTOCOL` or the cursor does not parse.
- `scopeSettle` checks `canReadSyncScope` and `floor > anchor` (then `resync`) on every call. A call holds at most 200 actions and closes before its JSON passes 1 MiB. `last` is true when no action is left above `nextFrom`. The last call reads the pending slots of the scope (`by_scope_pending`, `take(501)`); more than 500 returns `busy`.
- `unavailable` is not a reply. A transient server error reaches the client as a thrown query error, which the machine treats as a failure (5.4).
- `syncLog.getRange` gets the same auth flag: with no user it returns `{ status: "unauthenticated" }` instead of an empty page.
- `SNAPSHOT_PROTOCOL = 1` at the start. It changes when a table list, an index, a row shape or the cursor format changes.

### 2.2 The consistency argument

Let `T0` be the time of the page 0 transaction and `H` the head read there. Let `Tk` be the time of page `k` and `Ts` the time of the last settle call.

1. Each snapshot call shows its index ranges as of `Tk`. A write committed before `T0` is in every call.
2. A write committed after `T0` gets a position above `H` when it drains.
3. Settle calls read the actions above `H` in position order; a coalesced action that moves during the settle moves above the part already read, so the last call reaches the head as of `Ts`.
4. The last call reads every pending slot in the same transaction, so a write committed before `Ts` is drained (step 3) or pending (step 4).
5. For each entity the client takes the pending slot, else the newest action above `H`, else what the snapshot showed.

The composition is the scope membership at `Ts`. A row whose index value changed between calls (a move, or a channel row whose `created_at` moved) changed through a logged write after `T0`, so step 5 corrects it. A `busy` or failed settle call is retried from its own `from`, never from the anchor.

Model: `ScopeSync.tla`, rule `RefillExact`; traces 2, 3 and 5.

### 2.3 Settle projection, pending slots and lifecycle slots

- **Actions** are projected by `projectAction(row, viewer, true)` as `getRange` does, except channel entities (4.2). A projected `delete` carries no cargo (trace 5).
- **Pending slots** are `PendingSlot = { entity_type, entity_id, op: "upsert" | "delete", parent_id?: string }`, with no cargo. `parent_id` is the message id of a `chat_reactions` slot (4.3). An `upsert` slot is projected through `projectAction` on its `access` stamp; a caller who may not read it gets `op: "delete"`. A slot without `access` (as after a co-owner removal) is an `upsert` that the byIds read decides.
- **Lifecycle slots** are `LifecycleSlot = { entity_type: "scope" | "member" | "session_owner", entity_id, events: ("scope_added" | "scope_removed")[] }`.
- **Co-owner resolution.** A `session_owner` entry `session-owner:<C>` with `scope_removed` puts conversation `C` in the byIds read of 2.4, whatever else the read holds for `C`. `getInboxSessionsByIds` decides: returned keeps `C`, omitted removes it.
- `scope` events are applied after the commit, in order, as `SCOPE_ADDED` and `SCOPE_REMOVED` machine events. `member` events occur only in `team:` scopes, which the cutover retires; a settle read ignores them.

### 2.4 The byIds read before a commit

Before a settle commit, and before a range commit that holds deletes or thin upserts, the client:

1. records `byIdsStartSeq = logApplySeq` (6.1);
2. runs one batched byIds read (`apps/web/hooks/sync-feed-rows.ts:35-80`, 300 ids per call; `chat.messagesByIds` and `chat.reactionsByIds` for channel entities) for: every `upsert` without full cargo; every `delete` of a held row; every conversation of 2.3; every held row that the composition leaves out and another subscribed scope claims (6.4);
3. commits. For each row of the read:
   - if `lastLogApply[row] > byIdsStartSeq`, another scope's log wrote the row while the read was in flight: the commit leaves the row as it is (the newer write stands);
   - else if byIds returned it and `scopesOfRow` (6.4) of the returned fields meets the subscribed scopes: upsert;
   - else: remove (6.2). The removal never plants an `exclude`; it uses the authorized-delete ledger (6.2), so a row that comes back later through any path is accepted.

A byIds failure keeps the settle or range result in memory and retries the read with backoff (a failure, 5.4); it never stamps. The same `lastLogApply` check applies to every row the settle composition writes, not only to byIds rows.

Model: `ScopeOverlap.tla`, configuration `scope-overlap-no-fresh-byids` (the six-step loss of the review: a move to an unfollowed scope, a byIds read, a move into a followed scope, its upsert, then the stale removal).

### 2.5 Keyset pagination

`scopeSnapshot` never calls `.paginate()`. Each table of a scope kind has an index whose equality fields are fixed for the scope (3.2); the order inside one index value is the key `c` (`_creationTime`, or `created_at` for the channel timeline), then `_id`. A call runs:

```ts
const q = ctx.db
  .query(table)
  .withIndex(index, (q) => q.eq(field, value).gte(keyField, cursor.c)); // lte, desc, for the timeline
for await (const row of q) {
  if (row[keyField] === cursor.c && cursor.s.includes(row._id)) continue;
  if (pageFull(row)) break; // 2.6, checked before the row is added
  add(row);
}
```

The next cursor holds the last row's key and every id returned with that key, merged with `cursor.s` when the key did not change. When a table ends, the call moves to `{ t: t + 1, c: start, s: [], n: 0, w }` and continues. Trace 4 reads 130 docs in pages closed by a 2,000-byte cap and gets every row once, and no page passes the cap.

### 2.6 Call limits

A call closes before adding a row that would pass any of: the table's row limit for this call (docs 12, plans 25, other tables 100); 512 KiB of returned JSON; 8 MiB of loaded documents (the sum of `JSON.stringify(doc).length` before stripping); 1,000 scanned documents (rows that the window, access or silent check skips count too). A call always returns at least one row unless the scope is exhausted. A single row larger than 512 KiB after stripping is returned as `{ _id, partial: true }`, and the client reads it through byIds before the commit.

## 3. Scope coverage, indexes, row shapes and reset

### 3.1 Schema and write-time stamping

- New indexes: `by_home_scope` on `["home_scope"]` for `tasks`, `docs`, `plans` and `projects`; `by_assignee` on `tasks` (`["assignee"]`); `by_user_id` on `session_owners` (`["user_id"]`); `by_channel_timeline` on `chat_messages` (`["channel_id", "timeline", "created_at"]`).
- New fields: `projects.home_scope` (`dir:<team>` or `user:<owner>`, from `computeHomeScope`); `chat_messages.timeline`, true for a root or a broadcast reply, written on every insert and patch; `tasks.comment_count`.
- `home_scope` is stamped on every insert, patch and replace of `tasks`, `docs`, `plans`, `projects` and `chat_messages`. The build pass adds `projects` to `HOME_SCOPE_WORK_TABLES` (`apps/server/convex/changeLog.ts`, at the stack tip) and `DERIVED_HOME_TABLES` (`lib/home-scope-derivation.ts`), and adds `projects`, `chatReactions` and `chatThreadSummaries` to `ScopeScopedCollection` and `rowHomeScope` (web `store/scope-row-home.ts`).
- `comment_count` and `last_comment_at` are maintained in the write interceptor in `apps/server/convex/changeLog.ts`: an insert or delete of a `review_comments` row whose target is a task patches that task in the same transaction. No comment mutation maintains them by hand.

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
- Conversations: exactly the rule of `getInboxSessionsByIds` (the caller runs it or has a `session_owners` row; status `active` or `completed`), inside the window of 3.4.
- Channel rows: `canReadSyncScope` for the scope; each row kept when `!isSilentAgentRow(r) || isClosedAgentPlaceholder(r)`.

`user:<id>` covers exactly what `scopesForChange` fans to `user:<id>`. Trace 6 shows a team task, a personal task, a team doc and a teammate's task assigned to the owner in the `user:` log, and that only the assignee index finds the last one.

### 3.3 Row shapes

A snapshot row is exactly the row that the table's byIds query returns:

| Table           | Shape                                                                                                                                                                                                                   |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tasks`         | `taskWebList.webGetByIds` built by `enrichTasks(ctx, rows, userId, { comments: false })`: `creator`, `assignee_info`, `plan`, `session_count`, `graph_status`, stored `comment_count`; no `comments`, no `change_guide` |
| `docs`          | `docs.webGetByIds`: stripped (no `content`, `embedding`, `entries`), `display_title`, `author_name`, `author_image`, `author_username`, `plan_short_id`, `plan_status`                                                  |
| `plans`         | `plans.webGetByIds`: stored row plus `active_agents`, without the `PAYLOAD_DENYLIST` fields                                                                                                                             |
| `projects`      | `projects.webGetByIds`                                                                                                                                                                                                  |
| `conversations` | `inboxShelves.getInboxSessionsByIds`                                                                                                                                                                                    |
| `chat_messages` | `chat.messagesByIds` (4.4)                                                                                                                                                                                              |

Enrichment reads are batched once per call (users, plans, readiness lookups, live sessions). `comments` reaches the client only through `taskComments`, and doc bodies only through `docDetails`.

### 3.4 Windows

- **Conversations.** Page 0 fixes `w = now - 30 days` in the cursor. The `conversations` and `session_owners` tables keep only conversations whose stamp (max of `updated_at`, `_creationTime`, `inbox_stashed_at`, `inbox_dismissed_at`) is at least `w`; the reply's `windowFloor` is `w`. The prune covers only held conversations whose local stamp is at least `w`; older ones are left to `admitUnheldSessions` (`apps/web/store/cacheRetention.ts:84-101`).
- **Channel timeline.** `chat_timeline` returns the newest 500 admitted rows by `created_at` (roots and broadcast replies only); `n` counts them across calls. The last call returns `windowFloor` = the `created_at` of the oldest returned row (or `null` when the channel has fewer than 500). A `replyAsAnchor` row whose `created_at` moved to now is in the window, because the index orders by `created_at`.
- **Channel prune.** The settle prune covers only held timeline rows of the channel with `created_at` at least `windowFloor`. It never touches non-broadcast thread replies, whose home is the thread's own read (`chat.getThread`), and a busy thread cannot push roots out of the window.
- **Scrollback.** A `chat.listMessages` page below the window replaces the held timeline rows of that channel whose `created_at` is inside the page's range. It never removes a non-broadcast thread reply. Log actions apply to every held row of the channel, inside or outside the window.

### 3.5 Reset, not backfill

There is no backfill. The server data of the Swarm deployments is reset before the build ships, so every row has `home_scope`, `timeline` and `comment_count` from its first write. The client discards old caches: `CACHE_SCHEMA_VERSION` (`apps/web/store/persistence/schema.ts:23`) and the SQLite schema `VERSION` (`apps/web/store/persistence/sqlite/schema.ts:17`) go up by one, and the native cache drops its keys at the same bump. A discarded cache discards every scope cursor.

## 4. Channel scopes on the change log

### 4.1 Channel workspace keys and access

A channel's `workspace` is `public` (community), `team:<teamId>` (public and agent channels), or `restricted:<teamId>:<channelId>` (private and DM channels). `chat.ts:1580,1934` write the restricted form, and the test fixtures that seed `restricted:<id>` move to the three-part key.

One function decides channel access: `canReadChannel(ctx, userId, heldKeys, channel)` in `apps/server/convex/chatAccess.ts`, used by `canAccessChannel` and by the channel branch of `canReadSyncScope`:

| Key                  | Admitted when                                                                                                                                                                                                |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `public`             | `kind === "community"` and the caller is signed in                                                                                                                                                           |
| `team:<T>`           | `kind` is `public`, `agents` or undefined; `heldKeys` has `team:<T>`; `teamHasFeature(T, "chat")`                                                                                                            |
| `restricted:<T>:<C>` | `C === String(channel._id)`; `kind` is `private` or `dm`; `heldKeys` has `team:<T>`; `teamHasFeature(T, "chat")`; and a `chat_channel_members` row, or `kind === "dm"` and `hostsAnchorIn`, or `runsAgentIn` |
| anything else        | never                                                                                                                                                                                                        |

The reads of `team_id` at `apps/server/convex/lib/interestScopes.ts:69` and `apps/server/convex/chatAccess.ts:95,98` are replaced by this function. The workspace access guard covers it.

### 4.2 Stamps and projection of channel entities

- Tracked channel entities are `chat_messages` and `chat_reactions`. `scopesForChange` returns only `channel:<channelId>` for both.
- The stamp is `{ access_owner: <author>, access_key: "channel:<channelId>" }`.
- `projectAction` skips `authorizedFor` for an entity type in `CHANNEL_ENTITIES` and returns the row with its cargo, because `getRange` and `scopeSettle` already passed `canReadSyncScope` for the scope. A channel entity fans to no other scope.

### 4.3 What each chat write emits

| Write                                  | Actions in `channel:<id>`                                                                                                |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| message insert, edit, tombstone        | `upsert` of the message with cargo (a tombstone carries `deleted_at`)                                                    |
| message becomes silent, or hard delete | `delete` of the message                                                                                                  |
| silent row becomes visible             | `upsert` with full cargo                                                                                                 |
| reaction insert or delete              | `upsert` or `delete` of the `chat_reactions` row, with `parent_id = message_id` on the action row and on the outbox slot |
| thread reply                           | the reply's own action; the client refreshes the root's summary with one `chat.messagesByIds` call per apply (4.4)       |

`sync_actions` and `sync_outbox` get an optional `parent_id` field, kept on a `delete` and projected with it. A message write costs one outbox slot write and one scheduled drain in its transaction, then one head patch, one action write and one slot patch in the drain. Reactions and replies never patch a shared slot. A channel head bump wakes the `getHeads` query of its chunk (at most 16 scopes); this replaces the live `chat.listMessages` subscription of a followed channel.

### 4.4 `chat.messagesByIds` and `chat.reactionsByIds`

```ts
chat.messagesByIds({ ids: Id<"chat_messages">[] /* at most 100 */ }) => {
  messages: ChatMessageRow[];     // admitted (3.2); tombstones and closed placeholders included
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

- The client replaces the held `chatReactions` rows whose `message_id` is among the returned messages with the returned set.
- A reaction `delete` removes that reaction by id; its `parent_id` tells which message's row set to update.
- Removals use the authorized-delete ledger (6.2), never an exclude.
- `chatThreadSummaries` rows carry `channel_id`, so channel revoke and evict purge them with the channel's messages and reactions.

## 5. Client scope machine

### 5.1 Entry for each scope

`scopeMachine[scope]`, the one home of every scope fact:

| Field        | Meaning                                                                           |
| ------------ | --------------------------------------------------------------------------------- |
| `state`      | one of 5.2                                                                        |
| `attempt`    | `"<epoch>.<counter>"`; a new one for every `refilling`, `backfilling` and restart |
| `v`          | `SNAPSHOT_PROTOCOL` of the attempt                                                |
| `anchor`     | `snapshotPosition` of page 0                                                      |
| `page`       | next `SnapshotCursor`, or the next settle `from`                                  |
| `latestHead` | the highest pushed head seen, in every state                                      |
| `fails`      | consecutive failures                                                              |
| `retryAt`    | earliest time of the next request                                                 |
| `tombstoned` | true while the scope is revoked                                                   |
| `denyUntil`  | end of the deny window after a revocation                                         |

- `scopeRevocations` and `scopeSubscriptions.denied` are selectors over `scopeMachine`, never stored. The commit gate reads `tombstoned`.
- `scopeMachine` replicates to followers (classification `shared`), so their commit gate sees tombstones.
- Tombstoned entries are persisted in `db.meta` key `scopeTombstones`.
- Memory only: `seen` and the settle actions of the attempt, `startSeq` (6.1).
- `counter` is a window counter that resets only with `epoch` at sign-out; attempts are never compared across windows.
- The cursor is `syncMeta["synclog:v1:<scope>"]` in memory, persisted in its own `db.meta` row (6.2).

### 5.2 States

`not_subscribed`, `subscribing`, `backfilling`, `refilling`, `settling`, `live`, `breaker`, `evicted`, `revoked`.

### 5.3 State-by-event table

"Stale" means the reply's `attempt` is not the entry's, or the window demoted since the request; a stale reply is dropped with no other effect. "Restart" means: new attempt, `page` = first cursor, empty `seen`, `fails = 0`, state `refilling`, request page 0. Every `ok` reply sets `fails = 0`. "Active" means `subscribing`, `backfilling`, `refilling`, `settling`, `live` and `breaker`.

| State                                  | Event                                        | Guard                                                                                                                    | Next                         | Effects                                                                                                                                                                                                                                                                                                                          |
| -------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `not_subscribed`                       | `SUBSCRIBE`                                  | candidate, not denied                                                                                                    | `subscribing`                | add to `active` and a chunk                                                                                                                                                                                                                                                                                                      |
| active                                 | `HEAD(a=1)`                                  | scope present                                                                                                            | (rows below)                 | first `latestHead = max(latestHead, position)`                                                                                                                                                                                                                                                                                   |
| `refilling`, `settling`                | `HEAD(a=1)`                                  | `v` differs from the entry's                                                                                             | `refilling`                  | Restart with the new `v`                                                                                                                                                                                                                                                                                                         |
| `refilling`, `settling`                | `HEAD(a=1)`                                  | `v` unchanged                                                                                                            | unchanged                    | only `latestHead`                                                                                                                                                                                                                                                                                                                |
| `subscribing`                          | `HEAD(a=1)`                                  | cursor null (any floor), `position > 0`                                                                                  | `refilling`                  | Restart: a windowed `scopeSnapshot`, never `getRange` from 0                                                                                                                                                                                                                                                                     |
| `subscribing`                          | `HEAD(a=1)`                                  | cursor null, `position = 0`                                                                                              | `live`                       | stamp cursor 0 and `syncLogScopeStamps`                                                                                                                                                                                                                                                                                          |
| `subscribing`                          | `HEAD(a=1)`                                  | cursor set, `floor > cursor`                                                                                             | `refilling`                  | Restart                                                                                                                                                                                                                                                                                                                          |
| `subscribing`                          | `HEAD(a=1)`                                  | cursor set, `floor <= cursor < position`                                                                                 | `backfilling`                | new attempt; `getRange(from cursor)`                                                                                                                                                                                                                                                                                             |
| `subscribing`                          | `HEAD(a=1)`                                  | cursor set, `position <= cursor`                                                                                         | `live`                       | none                                                                                                                                                                                                                                                                                                                             |
| `live`                                 | `HEAD(a=1)`                                  | `floor > cursor`                                                                                                         | `refilling`                  | Restart                                                                                                                                                                                                                                                                                                                          |
| `live`                                 | `HEAD(a=1)`                                  | `floor <= cursor < position`                                                                                             | `backfilling`                | new attempt; `getRange(from cursor)`                                                                                                                                                                                                                                                                                             |
| `live`                                 | `HEAD(a=1)`                                  | `position <= cursor`                                                                                                     | `live`                       | none; the same entry object                                                                                                                                                                                                                                                                                                      |
| `backfilling`                          | `HEAD(a=1)`                                  | `floor > cursor`                                                                                                         | `refilling`                  | Restart                                                                                                                                                                                                                                                                                                                          |
| `backfilling`                          | `HEAD(a=1)`                                  | `floor <= cursor`                                                                                                        | `backfilling`                | only `latestHead`; the read in flight continues                                                                                                                                                                                                                                                                                  |
| `breaker`                              | `HEAD(a=1)`                                  | any                                                                                                                      | `breaker`                    | only `latestHead`                                                                                                                                                                                                                                                                                                                |
| `backfilling`                          | `RANGE(ok)`                                  | not stale, `from = cursor`                                                                                               | `backfilling` or `live`      | byIds read (2.4), then one commit: apply, stamp `cursor = nextFrom`. If `hasMore`, or `latestHead > nextFrom` and `nextFrom > from`: request `getRange(from nextFrom)` at once. If `latestHead > nextFrom` and `nextFrom = from` (no progress): a failure (5.4), retry after backoff. Else `live` and stamp `syncLogScopeStamps` |
| `backfilling`                          | `RANGE(resync)`                              |                                                                                                                          | `refilling`                  | Restart                                                                                                                                                                                                                                                                                                                          |
| `backfilling`                          | `RANGE(authorized: false)`                   |                                                                                                                          | `revoked`                    | Revoke                                                                                                                                                                                                                                                                                                                           |
| `refilling`                            | `PAGE(ok)`                                   | not stale, `next` not null                                                                                               | `refilling`                  | upsert rows (6.1), add ids to `seen` (6.4), record `anchor`, `v` and `windowFloor`, advance `page`; no prune, no stamp                                                                                                                                                                                                           |
| `refilling`                            | `PAGE(ok, done)`                             | not stale                                                                                                                | `settling`                   | as above; `page = anchor`; request `scopeSettle`                                                                                                                                                                                                                                                                                 |
| `refilling`                            | `PAGE(restart)`                              |                                                                                                                          | `refilling`                  | Restart with the reply's `v`                                                                                                                                                                                                                                                                                                     |
| `refilling`                            | `PAGE(revoked)`                              |                                                                                                                          | `revoked`                    | Revoke                                                                                                                                                                                                                                                                                                                           |
| `settling`                             | `SETTLE(ok, last: false)`                    | not stale                                                                                                                | `settling`                   | keep the actions in memory; `page = nextFrom`; request the next call                                                                                                                                                                                                                                                             |
| `settling`                             | `SETTLE(ok, last: true)`                     | not stale                                                                                                                | `backfilling` or `live`      | byIds read (2.4), then one commit: composition, prune (6.2 to 6.4), stamp `cursor = head`. `backfilling` (and request `getRange(from head)`) when `latestHead > head`; else `live` and stamp `syncLogScopeStamps`                                                                                                                |
| `settling`                             | `SETTLE(resync)` or `SETTLE(restart)`        |                                                                                                                          | `refilling`                  | Restart                                                                                                                                                                                                                                                                                                                          |
| `settling`                             | `SETTLE(revoked)`                            |                                                                                                                          | `revoked`                    | Revoke                                                                                                                                                                                                                                                                                                                           |
| `backfilling`, `refilling`, `settling` | `RANGE`, `PAGE` or `SETTLE(unauthenticated)` | not stale                                                                                                                | unchanged                    | not a failure; drop the request and wait; the next `HEAD(a=1)` reissues it from the same `page` or cursor                                                                                                                                                                                                                        |
| `backfilling`, `refilling`, `settling` | failure (5.4)                                | `fails + 1 < 5`                                                                                                          | unchanged                    | `fails + 1`, `retryAt = now + backoff`; retry the same request (`settling` retries from `page`, never from `anchor`)                                                                                                                                                                                                             |
| `backfilling`, `refilling`, `settling` | failure (5.4)                                | `fails + 1 = 5`                                                                                                          | `breaker`                    | keep the cursor; drop the attempt                                                                                                                                                                                                                                                                                                |
| `breaker`                              | `COOLDOWN_ELAPSED`                           | 5 minutes, network back, or page visible                                                                                 | `refilling` or `backfilling` | `refilling` (Restart) when the cursor is null or `floor > cursor` by the latest head; else `backfilling` from the cursor. Then `fails = 4` (half open)                                                                                                                                                                           |
| any                                    | `HEADS(a=0)`, loading, or error              |                                                                                                                          | unchanged                    | no sweep, revoke or stamp                                                                                                                                                                                                                                                                                                        |
| active                                 | `MISSING_IN_SWEEP`                           | chunk `a=1`; `h[i] === null`                                                                                             | `revoked`                    | Revoke                                                                                                                                                                                                                                                                                                                           |
| active                                 | `SCOPE_REMOVED(team T)`                      | `dir:T`, a channel with workspace `team:T` or `restricted:T:*`, or `project:P` whose held project has workspace `team:T` | `revoked`                    | Revoke                                                                                                                                                                                                                                                                                                                           |
| any                                    | `SCOPE_ADDED(team T)`                        |                                                                                                                          | (row below)                  | send `CLEAR_DENIAL` to every entry of T: `dir:T`, `project:P` of T, `channel:C` of T; recompute candidates                                                                                                                                                                                                                       |
| `revoked`                              | `CLEAR_DENIAL`                               |                                                                                                                          | `not_subscribed`             | clear `denyUntil`; keep `tombstoned` until an authorized head                                                                                                                                                                                                                                                                    |
| any                                    | `SCOPE_ADDED`, `CLEAR_DENIAL`                | not `revoked`                                                                                                            | unchanged                    | clear `denyUntil`                                                                                                                                                                                                                                                                                                                |
| active                                 | `EVICT`                                      | not a candidate after the grace window, or budget                                                                        | `evicted`                    | drop the attempt; Evict                                                                                                                                                                                                                                                                                                          |
| `evicted`                              | `SUBSCRIBE`                                  | candidate                                                                                                                | `subscribing`                | as `not_subscribed`                                                                                                                                                                                                                                                                                                              |
| `revoked`                              | `SUBSCRIBE`                                  | `denyUntil` passed                                                                                                       | `subscribing`                | `tombstoned` stays until an authorized head                                                                                                                                                                                                                                                                                      |
| `subscribing`                          | `HEAD(a=1)` with `tombstoned`                | `h[i] !== null`                                                                                                          | as the `subscribing` rows    | first clear `tombstoned` and its excludes                                                                                                                                                                                                                                                                                        |
| `revoked`                              | `LATE_COMMIT`                                | `tombstoned`                                                                                                             | `revoked`                    | the commit gate drops the write                                                                                                                                                                                                                                                                                                  |
| active                                 | `DEMOTED`                                    | the window lost the host role                                                                                            | `subscribing`                | drop attempts, `seen` and pending requests; keep the cursor; the window now follows the host's replicated state                                                                                                                                                                                                                  |
| active or candidate                    | `PROMOTED`                                   | the window became the elected host                                                                                       | `subscribing`                | 6.5 promotion steps first; then the next `HEAD(a=1)` decides as in the `subscribing` rows. `evicted`, `revoked` and `not_subscribed` entries do not change                                                                                                                                                                       |
| any                                    | `HYDRATED_FROM_DISK`                         | boot                                                                                                                     | see effects                  | tombstoned entries stay `revoked` with their `denyUntil`; other persisted scopes go to `not_subscribed` with their cursor, and `SUBSCRIBE` follows for candidates; attempts are never restored                                                                                                                                   |
| any                                    | `LEGACY_TEAM_CURSOR_FOUND`                   | `synclog:v1:team:<id>`                                                                                                   | unchanged                    | delete the key                                                                                                                                                                                                                                                                                                                   |
| any                                    | `SIGN_OUT` or account switch                 |                                                                                                                          | `not_subscribed`             | epoch + 1, counter 0; clear every entry, cursor, row, deferral and mark                                                                                                                                                                                                                                                          |

**Revoke**: purge the scope's parent and detail rows, its `chatReactions` and `chatThreadSummaries`, open details and protected rows included, except rows that another subscribed scope claims (6.4: a departed team member keeps the rows they own or are assigned, which their `user:` scope still serves). Plant the tombstone; clear the cursor and `syncLogScopeStamps`; remove the scope from `active` and its chunk; set `denyUntil`; persist the tombstone; publish `scopeRemoval` with `reason: "revoked"` (6.5).

**Evict**: remove the clean rows of the scope that no other subscribed scope claims (6.4); defer protected rows and rows held by an open detail (6.3, 7); clear the cursor and `syncLogScopeStamps`; persist; publish `scopeRemoval` with `reason: "evicted"`.

### 5.4 Failures, backoff and the breaker

A failure is a thrown query error, a timeout (30 s), a byIds failure before a commit, `busy`, or a range read without progress. `unauthenticated` is not a failure. Backoff: 1, 2, 4, 8, 16 s with 20% jitter. The fifth consecutive failure opens the breaker. The model shows that the scope never settles if the breaker cannot close (`scope-sync-no-breaker-cooldown`).

### 5.5 Roles

- Scope machines that persist run only on the window whose replication status has `holdsLock === true` (the elected host), as shared detail writes already do (`canWriteSharedDocDetails`).
- A solo window that does not hold the lock (a palette or people window alone, or any window inside the 8 s solo fallback) runs scope machines in memory only: it writes nothing to disk, publishes nothing, and discards its scope state on `DEMOTED`. There is no commit lock and no comparison of attempts across windows.

## 6. Removal, persistence, replication and protection

### 6.1 Writes from different scopes

The store keeps `logApplySeq`, a window counter that grows with every commit that writes a row from a scope (log apply, settle, byIds result, eviction or revocation removal), and `lastLogApply: Map<rowKey, number>` (memory only, at most 10,000 entries, least recently written dropped first, cleared at sign-out).

- An attempt records `startSeq` when it begins. A snapshot page upsert skips a row with `lastLogApply[row] > startSeq`.
- A settle commit and a byIds result skip a row with `lastLogApply[row] > byIdsStartSeq` (2.4).
- A dropped `lastLogApply` entry counts as 0, which can only make a commit write, never skip; the next log action for the row corrects it.

Model: `ScopeOverlap.tla`; every commit that writes the row, a removal included, records the sequence (the model found that a stale answer can otherwise bring back a row that another scope removed).

### 6.2 Persistence

Every removal by a scope (a prune, a log or settle delete, a byIds omission, an eviction, a revocation) is authoritative on disk.

- **Delete ledger.** `apps/web/store/idb-collection-diff.ts` gets `noteAuthorizedDeletes(key, ids)` and `authorizedDeletes: Map<string, Set<string>>`. `deleteAllowed` also returns true for an id in it, and the writer clears the ids after their write commits. It never touches `landedSnapshots` or `snapshotDrops`, and it plants no `pending` exclude. Each writer reads it:
  - Dexie: `collection-writer.ts`, through `durableDeletes` and `diffPatchedRows`.
  - SQLite: `sqlite/collections.ts:167-182`. The removal is a patched id, so the patched-id loop sees it without `hasSnapshotDrops`, and `afterCommit` clears it.
  - Native: `idb-cache.native.ts:254-281`.
- **Scope cursors in their own rows.** Each scope cursor is persisted as its own `db.meta` row, key `synclog:v1:<scope>`. The `syncMeta` blob that `holdLivenessSyncMeta` and `flushLivenessWrites` write leaves out every `synclog:v1:*` key, so a delayed liveness flush can never write an older scope cursor. Hydration reads the blob and the scope rows.
- **One transaction.** A scope commit is written by `writeScopeCommit(patches, state, scopes)` in `collection-writer.ts`: one Dexie `rw` transaction over the affected tables and `db.meta`, writing the rows, the scope cursor rows, `scopeTombstones` and `scopeDeferredRemovals` together. SQLite writes one call in one transaction. The native cache writes rows first and the cursor after them, so a crash leaves the cursor behind its rows, which the log repairs.
- **One writer.** Only the elected host writes these (5.5); a follower and a solo window without the lock never write the disk.

Model: `ScopeReplica.tla`, configuration `scope-replica-no-persist-prune`.

### 6.3 Protections and deferred removals

A row is protected when any of these holds:

- a `pending` lock (`field` or `include`) on `key:id` or its detail key, on this window;
- the shared outbox (`db.dispatchOutbox`) holds an unretired entry for the row or its detail, from any window, or `_isOutboxProtectionReady()` is false;
- `isProtectedChatState(row)`, which checks only `row._failedAt` and `row._failReason` (unsent local chat state). `sync_local_only` is a permanent server flag and protects nothing; the build pass removes it from that check;
- the id is a stub id (`temp_`, `team-stub-`, `chatstub-`, `projstub-`);
- `holdsUnsentComment(taskComments[id])`.

The outbox is shared by every window of the origin and account, so an unsent write from any window protects the row on every window.

A removal that hits a protected row, or a row held by an open detail (7), is deferred:

- **Storage.** `deferredRemovals: Map<rowKey, { scope, reason, cursor }>` is a per-window slice classified `local`. The host persists it in `db.meta` key `scopeDeferredRemovals`, in the scope commit's transaction. It is never a field on the row.
- **Release.** A new engine hook `_setProtectionReleased(callback)` calls back with the row keys whose protection may have cleared. It fires:
  - after `releaseRefusedLocks` (`middleware.ts:1292-1351`, the permanent rejection path);
  - after `applyReceiptRejection` (`:1359-1404`);
  - in `retireOutboxEntry` (`:1217-1236`) and at every `activeOutboxRowsById.delete`;
  - when the store removes a `pending` lock;
  - when another window retires an entry from the shared outbox.

  Each window watches the shared outbox. Every retire posts `{ type: "outboxRetired", rowKeys }` on the origin's existing storage `BroadcastChannel`, and each window also re-reads the outbox table when it becomes visible. The callback runs `applyDeferredRemovals(keys)`: a deferred row with no remaining protection and no open detail is removed, persisted (6.2) and published (6.5).

- **Sweep.** A second hook `_setProtectionReady(callback)` fires when `_isOutboxProtectionReady()` turns true and runs `applyDeferredRemovals` over every deferred row. A reloaded host keeps a deferral that any unsent write in the shared outbox still protects, and replays its own unsent writes.
- **Cancel.** An upsert of a deferred row clears its deferral.

Model: `ScopeReplica.tla` (`Prot` is origin-wide; `Ack` releases on every window; rule `DeferralJustified`); configurations `scope-replica-no-dirty-protect` and `scope-replica-no-follower-protect`.

### 6.4 Rows that two scopes claim

`scopesOfRow(table, row, viewerId)` is one pure function in a new library, `@codecast/sync-scopes`, shared by server and client:

| Table                                     | Scopes                                                                                                          |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `tasks`                                   | `user:<user_id>`; `user:<assignee>` when `isUserGrant(assignee)`; the home scope                                |
| `docs`, `plans`, `projects`               | `user:<user_id>`; the home scope                                                                                |
| `conversations`                           | `user:<user_id>`; `user:<viewerId>` when the row has `owned_by_me` (the client's only view of `session_owners`) |
| `chat_messages`                           | `channel:<channel_id>`                                                                                          |
| `chat_reactions`, `chat_thread_summaries` | `channel:<channel_id>`                                                                                          |

The home scope is `row.home_scope` when present, else `derivedHomeScope(row)` (`lib/home-scope-derivation.ts`, for rows whose cargo had a redundant `home_scope` stripped), else `user:<user_id>`.

- **Settle prune.** A held row that the composition of `S` lacks, and that `scopesOfRow` puts in another subscribed scope, goes into the byIds read of 2.4.
- **Log delete.** Every `delete` from `getRange` or `scopeSettle` goes through the same byIds read and rule; it never removes a row directly.
- **Eviction and revocation.** Skip a row that `scopesOfRow` puts in another subscribed scope. That scope keeps it current.
- **`seen` without a sibling.** `seen` holds, for each id the attempt saw, the row's fields as of its page (the same object the page upserted), so a settle commit can write the row back even when a sibling scope was revoked or evicted mid-refill and its purge removed the row. The commit upserts a seen row from `seen` when the composition keeps it and the store lacks it.

Model: `ScopeOverlap.tla`: S1 and S2 followed, S3 never followed; asynchronous byIds; `Leave` (eviction or revocation) of one scope while the other claims the row. Configurations: `scope-overlap-no-prune-byids` (the mutual-skip deadlock), `scope-overlap-no-delete-byids` (the move-delete race), `scope-overlap-no-fresh-byids` (the six-step loss).

### 6.5 `scopeRemoval` replication and promotion

`ReplicationUpdate` in `platform/packages/engine/src/replication.ts` gets a second `kind`:

```ts
{ key: string;                 // store collection
  kind: "scopeRemoval";
  ids: string[];               // one update per key per commit
  scope: string;
  reason: "deleted" | "moved" | "evicted" | "revoked";
  cursor: number | null }      // the scope cursor after the commit; null for evicted and revoked
```

- **Publish.** After its disk transaction, the host calls `host.publish([...scopeRemovals])`, then `host.tee` sends the commit's other patches, with the removed ids stripped by the same exclusion that `withoutEvictionPatches` uses. The host publishes a removal also for a row that it keeps under a deferral.
- **Snapshot.** `sendSnapshot` gets an option `omit(key, id)`; the host passes its deferred rows and sends one `scopeRemoval` per key for them after the chunks.
- **Follower apply.** `_applyScopeRemovals(update)` removes each id unless it is protected (6.3, the checks of `computePurgeSet` in web `store/scope-subscription-candidates.ts`) or held by an open detail (7), in which case it records a follower deferral. `reason: "revoked"` ignores protections and drops open details. The follower stamps no cursor from this update.
- **Promotion.** A window that becomes the elected host writes no rows:
  1. it applies every persisted tombstone to its own store (purge and revoke-publish);
  2. for each scope, it reads the rows, deferrals and cursor from disk, where the old host committed them before it published, replacing its replicated copy, and it replays its own unsent writes;
  3. it never writes a scope cursor lower than the persisted one;
  4. the scope goes to `subscribing` (5.3) and catches up from the disk cursor.

  Model: `Failover` in `ScopeReplica.tla`, configuration `scope-replica-no-promote-tombstone`.

- A host reload of a revoked scope publishes the revocation again.

## 7. Open rows that leave the store

- **Removal with an open page.** When a removal with reason `deleted` or `moved` hits a row whose page is open on the window, the client keeps the page and sends one single-id byIds probe of the row. The page shows a "checking" state (mark `probing`) until the answer. Returned: the mark is `moved`, with `movedTo` (the new home scope) and an "Open in new location" action that opens the row's canonical page. Omitted: the mark is `deleted`. A probe answer applies only while the mark is still `probing`; an answer that arrives after the page closed or after the row came back is dropped (model configuration `scope-replica-no-probe-fence`).
- **Eviction and revocation.** Eviction never marks a page and never probes: a row that an open page holds is kept with a deferral (6.3) and removed when the page closes. Revocation drops the open page without a mark.
- **Where the mark lives.**
  - Docs and tasks: on the detail row of the persisted detail collection, `docDetails[id].removed` and `taskComments[id].removed` (`{ mark, movedTo }`). The detail row also keeps a copy of the parent list row in `parent`, and the open page reads `docs[id] ?? docDetails[id].parent` (and the same for tasks).
  - Plans and projects, which have no detail collection: the parent row stays in `plans` or `projects` with a `removed` field, and every list reader of those collections leaves out rows with `removed`. The filter is set once in their registry entries.
  - A mark persists with its row, so a reload keeps it.
- **Closing.** Closing the page drops the mark, the detail row (docs, tasks) or the kept parent row (plans, projects), and applies a deferral that only the open page held. An upsert of the row clears the mark.
- **Read-only.** `mutativeMiddleware` enforces it once: after an `action()` draft runs, a patch that writes a row (or its detail) that carries `removed` rejects the whole action with `RowRemovedError`, and the draft is discarded. Sync writes and the mark's own writes are exempt.

Model: `DetailStep`, `ProbeServe` and `ProbeReply` in `ScopeReplica.tla`, rule `DetailHonest`.

## 8. Heads wire format

Request: `getHeads({ scopes })`, at most 16 scopes per chunk and 64 in all. Reply, aligned with the request:

```json
{ "a": 1, "v": 1, "h": [[1000000000, 999000000], null] }
```

- `a` is 1 when the caller is signed in, else 0 (and `h` is empty).
- `v` is `SNAPSHOT_PROTOCOL`.
- `h[i]` is `[position, floor]` for `scopes[i]`, or `null` when the caller may not read that scope.
- `resolveHeadsScopes` returns one entry per input index in input order, with no filtering and no dedupe, and throws above 64.
- Each chunk keeps the exact `scopes` array it sent with its reply, and pairs `h[i]` with `scopes[i]`.

The current reply is 88 bytes for one `user:` scope at position 1 (trace 9). The new one is 25 bytes at position 1 and 42 bytes at position 1,000,000,000 with floor 999,000,000. The 96-byte budget in `apps/web/perf/sync-budgets.ts` stays; the probe (`apps/web/scripts/sync-probe.ts`) changes with the format.

## 9. Single-writer source guard

A guard test (web `store/__tests__/scope-machine.guard.test.ts`) scans the production `.ts` and `.tsx` files of `apps/web` (with `scripts` and `perf`), `apps/mobile`, `packages` and `platform/packages/engine`. It fails on any of these outside the executor:

1. A dot or bracket assignment or `delete` of `scopeMachine`, `scopeSubscriptions` (other than `viewScopes` and `peerViews`), `syncLogScopeStamps` or `deferredRemovals`, or of a `removed` field.
2. `setState(...)` that names one of those keys.
3. A stored `scopeRevocations` or `scopeSubscriptions.denied` (they are selectors now).
4. `recordSyncMeta` or `clearSyncMeta` with a `synclog:` key, a scope key helper call, or any variable in a file that imports a helper.
5. `syncMeta[...] =` or `delete ...syncMeta[...]`; `syncTable("syncMeta", ...)`; `setState` with `syncMeta`.

Allowed, by file and function: everything in `scope-subscription-machine.ts`; `recordSyncMeta` and `clearSyncMeta` (which reject `synclog:` keys at run time) and `clearProtectedInboxMemory` in `inboxStore.ts`; `applyDeferredRemovals` and `_applyScopeRemovals`; the replicated `syncMeta` commit in `sync-replication.ts`; the boot merge in `inbox-hydration.ts` (which sends `HYDRATED_FROM_DISK` and never merges a cursor that the machine deleted after boot began); the view functions for `viewScopes` and `peerViews`.

## 10. Census of scope state writers

Paths starting with `web/` are relative to `apps/` on the cutover branch.

| Site                                                                              | Key                                                           | How                                 | Role     | Disposition                                                                                                     |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------- | ----------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------- |
| `web/store/slices/scope-subscription-machine.ts:626-683`                          | `scopeMachine`, `syncMeta` cursor                             | assign, replace                     | host     | executor; keep                                                                                                  |
| `web/store/slices/scope-subscription-machine.ts:410-418`                          | cursor, `syncLogScopeStamps`                                  | `delete`                            | host     | executor; keep                                                                                                  |
| `web/store/slices/scope-subscription-machine.ts:501-576,726-744`                  | `scopeSubscriptions`, `scopeRevocations`, `denied`, `pending` | assign, `delete`                    | host     | executor; `scopeRevocations` and `denied` become selectors (5.1)                                                |
| `web/store/slices/scope-subscription-slice.ts:133`                                | `scopeSubscriptions`                                          | `= result.state`                    | host     | move: the reconcile sends `SUBSCRIBE` and `EVICT` only                                                          |
| `web/store/slices/scope-subscription-slice.ts:183-187,478-484`                    | rows                                                          | purge outside an event              | host     | delete; eviction runs only from `EVICT`                                                                         |
| `web/store/slices/scope-subscription-slice.ts:41,92,621-643`                      | `scopeRevocations`, `pending`                                 | assign                              | both     | delete the stored copy; the follower reads `scopeMachine`                                                       |
| `web/store/slices/scope-subscription-slice.ts:406,422,705-717`                    | `scopeViewTargets`, `peerViews`                               | assign, spread                      | both     | allowed (view inputs)                                                                                           |
| `web/store/slices/scope-subscription-slice.ts:720-749`                            | `pending`; `purgeTeamScopeRows`                               | `delete`                            | none     | delete (no production caller)                                                                                   |
| `web/store/scope-subscription-candidates.ts:480-485`                              | none (reader)                                                 | `isProtectedChatState`              | both     | change: drop `sync_local_only` (6.3)                                                                            |
| `web/store/inboxStore.ts:12736-12769`, `:11153-11157`                             | `syncMeta`                                                    | `recordSyncMeta`, `clearSyncMeta`   | host     | keep; reject `synclog:` keys                                                                                    |
| `web/store/inboxStore.ts:10142-10174`                                             | rows                                                          | `_applyReplicatedRemovals`          | follower | keep for plain removes; scope removals use `_applyScopeRemovals` (6.5)                                          |
| `web/store/inboxStore.ts:14220-14225`                                             | `syncLogScopeStamps`                                          | raw `set()`                         | host     | move into the executor                                                                                          |
| `web/store/inboxStore.ts:14789`                                                   | every key                                                     | `setState(reset)`                   | both     | keep; `SIGN_OUT` runs first (callers `web/store/principalBoundary.ts:28`, `web/hooks/useCodecastSignOut.ts:23`) |
| `web/store/sync-replication.ts:447-479`                                           | whole `syncMeta`                                              | `syncTable("syncMeta", singleton)`  | follower | keep as the replicated commit                                                                                   |
| `web/store/sync-replication.ts:651-724`                                           | role, IDB writer                                              | solo fallback, demotion, promotion  | both     | change: scope machines persist only with `holdsLock`; send `DEMOTED` and `PROMOTED` (5.5, 6.5)                  |
| `web/store/sync-replication.ts:711-719`                                           | tee                                                           | `withoutEvictionPatches`            | host     | change: strip and publish scope removals (6.5)                                                                  |
| `web/store/inbox-hydration.ts:398`                                                | `syncMeta` and more                                           | `setState(updates)`                 | both     | keep; read scope cursor rows; send `HYDRATED_FROM_DISK`                                                         |
| `web/store/idb-collection-diff.ts:40-126`                                         | disk delete gate                                              | `deleteAllowed`                     | host     | change: delete ledger (6.2)                                                                                     |
| `web/store/persistence/collection-writer.ts:81-232`                               | Dexie rows                                                    | per-table transactions              | host     | change: `writeScopeCommit` (6.2)                                                                                |
| `web/store/persistence/idb-liveness-lane.ts:165-263`                              | `syncMeta` blob                                               | delayed flush                       | host     | change: leave out `synclog:v1:*` keys (6.2)                                                                     |
| `web/store/persistence/sqlite/collections.ts:151-216`                             | SQLite rows                                                   | `deleteAllowed`                     | host     | change: delete ledger                                                                                           |
| `web/store/idb-cache.native.ts:254-318`                                           | native rows                                                   | no transaction                      | host     | change: delete ledger; rows before cursor                                                                       |
| `web/store/persistence/outbox.ts:30-62`                                           | shared outbox                                                 | put, delete                         | all      | change: post `outboxRetired` on delete (6.3)                                                                    |
| `web/store/scope-row-home.ts:1-60`                                                | none (reader)                                                 | `rowHomeScope`                      | both     | change: replaced by `scopesOfRow` (6.4); add `projects`, `chatReactions`, `chatThreadSummaries`                 |
| `web/store/persistence/schema.ts:23`, `web/store/persistence/sqlite/schema.ts:17` | cache versions                                                | constants                           | both     | bump (3.5)                                                                                                      |
| `web/store/mutativeMiddleware.ts`                                                 | action drafts                                                 | middleware                          | all      | change: reject writes to rows with `removed` (7)                                                                |
| `platform/packages/engine/src/replication.ts:20-45`                               | `ReplicationUpdate`                                           | type                                | both     | change: `scopeRemoval` (6.5)                                                                                    |
| `platform/packages/engine/src/replicationRuntime.ts:110-183`                      | `sendSnapshot`                                                | snapshot                            | host     | change: `omit` option (6.5)                                                                                     |
| `platform/packages/engine/src/middleware.ts:1217-1404,2422-2480`                  | protections                                                   | rejection and retire paths          | all      | change: `_setProtectionReleased`, `_setProtectionReady` (6.3)                                                   |
| `web/scripts/inbox-log-probe.ts:52`, `web/scripts/sync-probe.ts:91-93`            | cursor                                                        | `recordSyncMeta(scopeMetaKey(...))` | probe    | go through `transitionScope`                                                                                    |
| `web/hooks/use-sync-change-feed.ts:165-214`                                       | rows                                                          | byIds omission plants an exclude    | host     | change: ledger, no exclude (2.4)                                                                                |

Changes to `platform/packages/engine` follow the vendored-package steps in `CLAUDE.md`.

## 11. Observed traces

`apps/server/convex/interest-scope-sync.trace.test.ts` runs the real Convex handlers with `convex-test`. The fixture has a team with an owner and a teammate, an outsider, two projects, 6 tasks, 130 docs and 5 plans in the main project, a task in the other project, a personal task, a team doc without a project, a teammate's task, and a channel. The drain runs only when the test calls `syncOutbox.drain`. The keyset and settle readers in the test are references for 2.3 to 2.5; they read by `_creationTime` with a `home_scope` filter, the order that `by_home_scope` gives.

| #   | Test                                                   | What it shows                                                                                                                                                                    |
| --- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | a save opens an outbox slot at position 0              | the head moves only when the drain runs                                                                                                                                          |
| 2   | a task moved between keyset pages                      | the pages keep a task that moved out and miss one that moved in; the paged settle with pending slots is exact before the drain; after the drain, 1-action settle pages are exact |
| 3   | a doc deleted after its page                           | 11 keyset pages of 12 docs keep the deleted doc; the settle read removes it                                                                                                      |
| 4   | keyset pages that close at a byte cap                  | pages closed at 2,000 bytes (checked before a row is added) return all 130 docs once, and no page passes the cap                                                                 |
| 5   | the settle read projects actions and pending slots     | with cargo on: the owner gets upserts with cargo; an outsider gets deletes without cargo                                                                                         |
| 6   | the user scope log holds owned rows and assigned tasks | the `user:` log and the owned and assignee reads agree                                                                                                                           |
| 7   | a team row without a project fans to its dir scope     | the `dir:` log and keyset read agree; `projects` carry no `home_scope` today                                                                                                     |
| 8   | chat messages never reach the change log               | 9 messages and no actions, slots or head for the channel                                                                                                                         |
| 9   | the heads reply grows with the digits of its positions | 88 bytes for one `user:` scope at position 1; each digit adds one byte                                                                                                           |

Run: `cd apps/server && bun test convex/interest-scope-sync.trace.test.ts`.

## 12. TLA+ models

Three models compose: `ScopeReplica` and `ScopeOverlap` take a settle as one exact step, which `ScopeSync` proves (`RefillExact`).

**`tests/models/ScopeSync.tla`** models the refill protocol of one scope:

- moves, deletes, the late drain, retention, revocation and restoration;
- cold starts with `floor = 0` and with `floor > 0`, both refilled from the snapshot;
- head pushes and `latestHead`;
- snapshot pages, settle pages with `busy`, `resync`, pending slots and the head;
- range reads;
- replies in flight fenced by attempt and account epoch, and `unauthenticated` replies that wait without counting as failures;
- host changes that start from the cursor without reading the server floor;
- sign-out, eviction, the breaker with its half-open cooldown, and liveness under weak fairness.

**`tests/models/ScopeReplica.tla`** models the stores of one scope across two windows and the disk:

- exact host commits (`up`, `del`, `prune`), persisted with the cursor and replicated;
- origin-wide protection from the shared outbox, deferrals released on every window when an entry retires, and the reload sweep;
- promotion that adopts the disk without writing, after applying tombstones;
- revocation purges, eviction that keeps an open row without a mark;
- the asynchronous detail probe with its fence.

**`tests/models/ScopeOverlap.tla`** models one row in S1 and S2 (followed) and S3 (never followed), with moves, deletes, retention, log applies, settles, an asynchronous byIds request and reply, and eviction or revocation of one scope while the other claims the row.

Budgets: `ScopeSync` 3 (liveness 2), `ScopeReplica` 5, `ScopeOverlap` 3. Each configuration runs in about 6 s or less locally; the largest has 339,808 states.

| Configuration                            | Guard removed                                                                                                                                      | Result                                                                                                      |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `scope-sync`                             | none                                                                                                                                               | `RefillExact`, `LiveExact`, `NoCrossAccount`, `RevokedGone` hold                                            |
| `scope-sync-liveness`                    | none                                                                                                                                               | `Converges` holds                                                                                           |
| `scope-sync-no-attempt-fence`            | accept a reply of an earlier attempt                                                                                                               | `RefillExact` fails                                                                                         |
| `scope-sync-no-pending-in-settle`        | last settle call without pending slots                                                                                                             | `RefillExact` fails                                                                                         |
| `scope-sync-no-floor-restart`            | settle on after the floor passed the anchor                                                                                                        | `RefillExact` fails                                                                                         |
| `scope-sync-no-epoch-fence`              | accept a reply of the previous account                                                                                                             | `NoCrossAccount` fails                                                                                      |
| `scope-sync-no-latest-head`              | drop head pushes while a read is in flight                                                                                                         | `Converges` fails: a write that drains during the read stays stranded                                       |
| `scope-sync-no-breaker-cooldown`         | the breaker never closes                                                                                                                           | `Converges` fails                                                                                           |
| `scope-replica`                          | none                                                                                                                                               | `LiveExact`, `FollowerSynced`, `NoLostLocalWrites`, `DetailHonest`, `RevokedGone`, `DeferralJustified` hold |
| `scope-replica-no-persist-prune`         | prune kept on disk                                                                                                                                 | `LiveExact` fails after a reload                                                                            |
| `scope-replica-no-replicate-removal`     | prune not replicated                                                                                                                               | `FollowerSynced` fails                                                                                      |
| `scope-replica-no-follower-protect`      | the follower removes a protected row                                                                                                               | `NoLostLocalWrites` fails                                                                                   |
| `scope-replica-no-dirty-protect`         | the host removes a protected row                                                                                                                   | `NoLostLocalWrites` fails                                                                                   |
| `scope-replica-no-probe-fence`           | a probe answer applies after the page closed or the row came back                                                                                  | `DetailHonest` fails                                                                                        |
| `scope-replica-no-follower-pinned-purge` | a follower with the page open keeps it when the replicated revocation arrives (the follower is the window that was demoted by an earlier failover) | `RevokedGone` fails                                                                                         |
| `scope-replica-no-promote-tombstone`     | a promoted window serves before applying the tombstone                                                                                             | `RevokedGone` fails                                                                                         |
| `scope-overlap`                          | none                                                                                                                                               | `OverlapExact` holds                                                                                        |
| `scope-overlap-no-prune-byids`           | a prune skips a row another scope claims                                                                                                           | `OverlapExact` fails: a deleted row survives both settles                                                   |
| `scope-overlap-no-delete-byids`          | a log delete removes directly                                                                                                                      | `OverlapExact` fails: a moved row is lost                                                                   |
| `scope-overlap-no-fresh-byids`           | a byIds answer overrides a newer log write                                                                                                         | `OverlapExact` fails: the six-step loss                                                                     |

Rules that the models found and this document states: the host replicates removals it defers (6.5); a promoted window applies tombstones first and adopts the disk (6.5); protection is origin-wide and every window releases deferrals when an entry retires (6.3); a stale byIds answer must not bring back a row another scope removed, so every row write records the sequence (6.1); a probe answer needs a fence (7).

Run: `JAVA_HOME=/opt/homebrew/opt/openjdk bun tests/models/run-models.ts`.

## 13. Coverage for each cell

| Cell                                                         | Coverage                                                                                                                             |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| 2.2 exact composition with late positions                    | `RefillExact` and 3 mutations; traces 2, 3                                                                                           |
| 2.3 projection, pending slots, `parent_id`                   | Trace 5; unit for channel entities and reaction slots                                                                                |
| 2.3 co-owner resolution                                      | Unit: an access-stripped conversation upsert and `scope_removed` in one read resolve through byIds                                   |
| 2.4 byIds freshness and no exclude                           | `ScopeOverlap` and `no-fresh-byids`; unit for the ledger path                                                                        |
| 2.5, 2.6 keyset cursor, ties, empty tables, limits           | Traces 3, 4; unit with equal keys and with an empty `user:` scope in one call                                                        |
| 3.1 stamping, `timeline`, `comment_count` in the interceptor | Trace 7 (today); unit for each table and for `review_comments` insert and delete                                                     |
| 3.2 coverage and admission                                   | Trace 6; unit for conversations against `getInboxSessionsByIds`                                                                      |
| 3.3 row shapes equal byIds                                   | Unit: snapshot row deep-equals the byIds row for each table                                                                          |
| 3.4 windows                                                  | Unit: conversations at the window edge; 501 timeline rows; a `replyAsAnchor` row; a 600-reply thread; scrollback with an open thread |
| 4.1 channel access                                           | Unit in `apps/server/convex/interest-scopes.access.test.ts` for every row of the table; workspace access guard                       |
| 4.2 to 4.4 channel actions, byIds endpoints                  | Trace 8 (today); unit after the change                                                                                               |
| 5.3 `HEAD` in every state                                    | `HeadPush`, `After`; `no-latest-head`                                                                                                |
| 5.3 cold start with `floor = 0`                              | `ScopeSync` `Init` with `floor \in {0, 2}`                                                                                           |
| 5.3 paging, settle, range                                    | `RequestPage`, `RequestSettle`, `RequestRange`, `Receive`                                                                            |
| 5.3 `unauthenticated` replies                                | `ScopeSync` `Send` and `Receive` (they wait); unit                                                                                   |
| 5.3 stale replies                                            | `Fresh`; `no-attempt-fence`, `no-epoch-fence`                                                                                        |
| 5.3 breaker                                                  | `Failed`, `Cooldown`; `no-breaker-cooldown`                                                                                          |
| 5.3 range without progress                                   | Unit                                                                                                                                 |
| 5.3 revocation, `CLEAR_DENIAL`, restoration                  | `Revoke`, `Restore`, `Resubscribe`; unit for `SCOPE_ADDED` clearing denials                                                          |
| 5.3 `DEMOTED`, `PROMOTED`, `HYDRATED_FROM_DISK`              | `HostChange` (`ScopeSync`); `Failover`, `Reload` (`ScopeReplica`); unit for tombstones at boot                                       |
| 5.3 `SIGN_OUT`                                               | `SignOut`, `NoCrossAccount`                                                                                                          |
| 5.5 solo windows in memory only                              | Unit with an ineligible solo window: no disk write, state dropped on `DEMOTED`                                                       |
| 6.1 sequence on every row write                              | `ScopeOverlap` (`Remove` records the sequence)                                                                                       |
| 6.2 ledger, cursor rows, one transaction                     | `no-persist-prune`; mount tests on Dexie and SQLite, and a liveness flush after a scope commit                                       |
| 6.3 shared outbox protection and release                     | `ScopeReplica` `Prot`, `Ack`, `DeferralJustified`; unit for each hook and the `outboxRetired` message                                |
| 6.4 overlapping scopes, `seen`, revoke keeps claimed rows    | `ScopeOverlap` and 3 mutations; unit for `scopesOfRow`                                                                               |
| 6.5 `scopeRemoval`, promotion                                | `FollowerApply`, `Failover`; `no-replicate-removal`, `no-promote-tombstone`; engine unit                                             |
| 7 open rows, probe, eviction, read-only                      | `DetailStep`, `ProbeReply`, `Evict`; `no-probe-fence`; mount test for `RowRemovedError`                                              |
| 8 aligned heads within 96 bytes                              | `bun apps/web/perf/sync-budgets.ts`; trace 9; unit for duplicates and refused scopes                                                 |
| 9 source guard                                               | the guard test with a fixture for each pattern                                                                                       |

## 14. Open questions

None blocks the build.

1. **Should `scopesOfRow` live in a new library?** Applied: yes, `@codecast/sync-scopes`, because both the server (`scopesForChange`) and the web store need the same function, and today the server's copy lives in `syncLog.ts`. The alternative, a web copy, would drift.
2. **Should the outbox watch be a Dexie live query instead of a message?** Applied: a message on the existing storage channel plus a re-read on visibility, which works on SQLite and native too.

## 15. Resolution of the third review

| Finding                                                                                                                                                                                             | Resolution                                                                                |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 1 reactions not fetchable; revocation leaks reactions and summaries                                                                                                                                 | 4.3, 4.4, 3.1 (`ScopeScopedCollection`), 5.3 Revoke                                       |
| 2 chat window: `replyAsAnchor`, thread starvation, scrollback, predicate, `floor = 0`                                                                                                               | 3.1 (`timeline`, `by_channel_timeline`), 3.2, 3.4, 5.3 (`subscribing` rows); model `Init` |
| 3 async byIds race, settle overwrite, `seen`, exclude on omission                                                                                                                                   | 2.4, 6.1, 6.4; `ScopeOverlap`                                                             |
| 4 two writers, promotion, `syncMeta` blob, shared outbox                                                                                                                                            | 5.5, 6.2, 6.3, 6.5; `ScopeReplica` `Prot`, `Failover`                                     |
| 5 co-owner ordering, `scope_added`                                                                                                                                                                  | 2.3                                                                                       |
| 6 unauthenticated, `unavailable`, `PROMOTED`, `HYDRATED_FROM_DISK`, `CLEAR_DENIAL`, `HEAD` rows, `RANGE(ok)`, `DEMOTED`, eviction marks                                                             | 2.1, 5.3, 5.4, 7; `ScopeSync` `HostChange`, `ScopeReplica` `Evict`                        |
| 7 `sync_local_only`, `canReadChannel`, revoke vs `user:`, conversation filter                                                                                                                       | 6.3, 4.1, 5.3 Revoke and 6.4, 3.2                                                         |
| 8 one home for revocation, persisted marks, traces, models, SHAs                                                                                                                                    | 5.1, 7, 11, 12, the preamble                                                              |
| Guesses: `scopesOfRow`; `count` and `windowFloor`; empty tables; `reactionsByIds`; details for plans and projects and read-only; `syncMeta` and ledger and SQLite; `comment_count`; unauthenticated | 6.4; 2.1; 2.1; 4.4; 7; 6.2; 3.1; 2.1 and 5.3                                              |
