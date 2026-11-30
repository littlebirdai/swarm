# Interest-Scope Sync

Interest-scope sync replaces the team-wide fan-out with one change log per scope. The web client follows a set of scopes: `user:<id>`, `dir:<team>`, `project:<id>` and `channel:<id>`. For each scope it keeps a cursor into the server change log (`sync_actions`, with one head row per scope in `sync_heads`). It evicts scopes that it no longer shows. When the log floor passes a cursor, the client refills the scope from a paged snapshot (`syncLog.scopeSnapshot`), settles it against the log (`syncLog.scopeSettle`), and replaces the rows that it holds for that scope.

This document is the specification for the build pass. Section 14 maps every item of the round-2 review to the section that resolves it.

Paths that start with `apps/`, `packages/` or `platform/` name files on this branch. Section 9 also names files that the later pull requests in this stack add; those paths start with `web/` and are relative to `apps/` at the tip of the stack (commit c787cbf59, branch `feat/interest-scope-cutover`).

Contents:

1. Facts the design depends on
2. Server snapshot and settle read
3. Scope coverage, indexes, row shapes and reset
4. Channel scopes on the change log
5. Client scope machine
6. Removal, persistence, replication and protection
7. Heads wire format
8. Single-writer source guard
9. Census of scope state writers
10. Observed traces
11. TLA+ models
12. Coverage for each cell
13. Open questions
14. Resolution of the round-2 review

## 1. Facts the design depends on

| Fact                                                                                                                                                                                                                                                   | Source                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every mutation from `apps/server/convex/functions.ts` sends its sync actions through `sync_outbox`. A new slot has `position: 0`; the drain assigns the position about 25 ms later, or later under lag.                                                | `apps/server/convex/syncOutboxWriter.ts:30-117`, `apps/server/convex/syncOutbox.ts:17-85`; trace 1                                                                                                                            |
| The drain allocates the next head position, so a write committed after a head read gets a higher position than that read.                                                                                                                              | `apps/server/convex/syncLog.ts:406-438`                                                                                                                                                                                       |
| Each entity has at most one action row for each scope. A new write moves that row to the new position and merges the cargo.                                                                                                                            | `apps/server/convex/syncLog.ts:458-570`                                                                                                                                                                                       |
| A co-owner removal emits `session_owner` / `session-owner:<conversationId>` / `scope_removed` in the former owner's `user:` scope, not a conversation `delete`.                                                                                        | `apps/server/convex/changeLog.ts:627-646`                                                                                                                                                                                     |
| `getRange` deletes already go through the authorized `byIds` read before the client removes a row; a row that the read omits is removed with an exclude.                                                                                               | `apps/web/hooks/use-sync-change-feed.ts:165-214,335-341`                                                                                                                                                                      |
| `chat_messages` is not in the change log; a channel scope has no actions and head 0.                                                                                                                                                                   | `apps/server/convex/changeLog.ts:109-125`; trace 8                                                                                                                                                                            |
| `chat_messages.created_at` is patched after insert (`replyAsAnchor`).                                                                                                                                                                                  | `apps/server/convex/chat.ts:6139-6162`                                                                                                                                                                                        |
| Private and DM channels store `workspace: "restricted:<channelId>"`, which names no team. `canAccessChannel` reads `channel.team_id`, and admits DM anchor hosts (`hostsAnchorIn`) and agent runners (`runsAgentIn`).                                  | `apps/server/convex/chat.ts:1580,1934`, `apps/server/convex/chatAccess.ts:85-175`                                                                                                                                             |
| No table has an index on `home_scope`; `projects` has no `home_scope`.                                                                                                                                                                                 | `apps/server/convex/schema/*.tables.ts`; trace 7                                                                                                                                                                              |
| A docs page that loads more than 12 full documents runs out of memory (`TooMuchMemoryCarryOver`).                                                                                                                                                      | `apps/server/convex/docs.ts:1434-1450`                                                                                                                                                                                        |
| Convex `.paginate()` loads all `numItems` documents and returns one cursor after the last one, so it cannot stop at a byte cap.                                                                                                                        | Convex query semantics; trace 4 shows the keyset alternative                                                                                                                                                                  |
| The list rows that byIds returns are enriched: tasks by `enrichTasks` (comments with session info, creator, assignee, plan, graph status), docs by author and plan joins, plans by `enrichPlansWithLiveness`.                                          | `apps/server/convex/lib/taskEnrich.ts:150-220`, `apps/server/convex/docs.ts:1280-1360`, `apps/server/convex/plans.ts:1893-1930`                                                                                               |
| A disk delete passes only through `deleteAllowed`: an exclude, a non-Convex id, or a whole-collection snapshot drop. `noteSnapshotSync` marks the whole key as landed, and boot then drops every cached row of that key that the live set lacks.       | `apps/web/store/idb-collection-diff.ts:40-126`                                                                                                                                                                                |
| Dexie writes each collection in its own transaction; `syncMeta` goes to the liveness lane, which writes held rows and `syncMeta` in one transaction up to 60 s later. SQLite writes one call in one transaction. The native cache has no transactions. | `apps/web/store/persistence/collection-writer.ts:81-232`, `apps/web/store/persistence/idb-liveness-lane.ts:165-263`, `apps/web/store/persistence/sqlite/collections.ts:151-216`, `apps/web/store/idb-cache.native.ts:254-318` |
| The replication engine has `host.tee` (patch diffs), `host.publish` (arbitrary updates) and `sendSnapshot` (every row of every replicated key, no filter). `ReplicationUpdate.kind` has one value, `authoritativeRemoval`.                             | `platform/packages/engine/src/replication.ts:20-45`, `platform/packages/engine/src/replicationRuntime.ts:73-172`                                                                                                              |
| No engine hook fires when a protection clears. The store hooks are `_handleReceiptRejection` and `_handleReceiptAcknowledgement`.                                                                                                                      | `platform/packages/engine/src/middleware.ts:1292-1404,2422-2480`                                                                                                                                                              |
| A solo window (`armSoloFallback`, 8 s) runs as host without the Web Lock until a snapshot demotes it, so two hosts can overlap.                                                                                                                        | `apps/web/store/sync-replication.ts:651-695`                                                                                                                                                                                  |
| The inbox keeps unheld sessions whose stamp (max of `updated_at`, `_creationTime`, `inbox_stashed_at`, `inbox_dismissed_at`) is within 30 days, at most 1200.                                                                                          | `apps/web/store/cacheRetention.ts:64-122`, `packages/inbox/src/inboxProjection.ts:1097`                                                                                                                                       |
| The heads reply on this branch is 88 bytes for one scope at position 1. Each digit adds a byte.                                                                                                                                                        | trace 9                                                                                                                                                                                                                       |

Traces are numbered as in section 10.

## 2. Server snapshot and settle read

### 2.1 Interface

```ts
type SnapshotCursor = {
  t: number;          // index of the table in the scope kind's table list
  c: number;          // _creationTime of the last row returned from table t
  s: string[];        // ids already returned with _creationTime === c
  w?: number;         // window floor (section 3.4), fixed by page 0
};

syncLog.scopeSnapshot({
  scope_key: string,
  v: number,          // SNAPSHOT_PROTOCOL the client knows
  attempt: string,    // echoed in every reply
  after: SnapshotCursor | null,
}) => SnapshotReply

type SnapshotReply =
  | { status: "ok"; v: number; attempt: string;
      snapshotPosition?: number;   // page 0 only: head read in this transaction
      table: "projects" | "tasks" | "docs" | "plans" | "conversations"
           | "session_owners" | "assigned_tasks" | "chat_messages";
      rows: Row[];                 // section 3.3 shapes
      extra?: ChatExtra;           // channel scopes only (section 4.4)
      next: SnapshotCursor | null;
      done: boolean }
  | { status: "revoked" | "unauthenticated" | "unavailable"; attempt: string }
  | { status: "restart"; v: number; attempt: string };

syncLog.scopeSettle({
  scope_key: string,
  v: number,
  attempt: string,
  anchor: number,     // snapshotPosition of page 0
  from: number,       // anchor on the first call, then nextFrom
}) => SettleReply

type SettleReply =
  | { status: "ok"; v: number; attempt: string;
      actions: RangeAction[];      // projected; cargo included (cargo: true)
      nextFrom: number;
      last: false }
  | { status: "ok"; v: number; attempt: string;
      actions: RangeAction[];
      nextFrom: number;
      last: true;
      pending: PendingSlot[];      // section 2.3
      lifecycle: LifecycleSlot[];  // section 2.3
      head: number }               // sync_heads.position in this transaction
  | { status: "resync" | "busy" | "revoked" | "unauthenticated" | "unavailable";
      attempt: string }
  | { status: "restart"; v: number; attempt: string };
```

- `scopeSnapshot` checks `canReadSyncScope` on every page. It returns `restart` when `v` is not `SNAPSHOT_PROTOCOL` or the cursor does not parse.
- `scopeSettle` checks `canReadSyncScope` and `floor > anchor` (then `resync`) on every page.
- A settle page holds at most 200 actions and closes before its returned JSON passes 1 MiB; it reads at most 201 action rows (at most 3.3 MiB with 16 KiB cargo each), well under the Convex read limits. `last` is true when no action is left above `nextFrom`.
- The last page reads every pending outbox slot of the scope (`by_scope_pending`, `take(501)`). More than 500 returns `busy`.
- `SNAPSHOT_PROTOCOL = 1` at the start. It changes when a table list, a pagination index, a row shape or the cursor format changes.

### 2.2 The consistency argument

Let `T0` be the time of the page 0 transaction and `H` the head position read there (`snapshotPosition`). Let `Tk` be the time of page `k` and `Ts` the time of the last settle page.

1. Each snapshot page shows the rows of its index range as of `Tk`. A write committed before `T0` is in every page.
2. A write committed after `T0` gets a position above `H` when it drains (section 1).
3. Settle pages read the actions above `H` in position order. A coalesced action that moves during the settle moves above the part already read, so the last page reaches the head as of `Ts`.
4. The last page reads every pending slot in the same transaction. A write committed before `Ts` is drained (step 3) or pending (step 4).
5. For each entity the client takes, in this order: the pending slot; else the newest action above `H`; else what the pages showed. Any write after `T0` is in step 3 or 4 and is newer than any page; without one, the page value is current.

The composition is the scope membership at `Ts`. The client stamps `cursor = head` of the last page. Pending slots drain later above that head, and the range delivers them again; merge patches are idempotent.

A `busy` or failed settle page is retried from its own `from`, never from the anchor. Steps 3 to 5 hold for any `from` that the client has already read up to, because a moved action always lands above it.

Model: `ScopeSync.tla`, rule `RefillExact`, with mutations `scope-sync-no-pending-in-settle`, `scope-sync-no-floor-restart` and `scope-sync-no-attempt-fence`. Traces 2, 3 and 5.

### 2.3 Settle projection, pending slots and lifecycle slots

- **Actions** are projected by `projectAction(row, viewer, true)` exactly as `getRange` does (`apps/server/convex/syncLog.ts:794-819`), except for channel entities (section 4.2).
- **Pending slots** are thin: `PendingSlot = { entity_type, entity_id, op: "upsert" | "delete" }`, with no cargo. An `upsert` slot is projected through `projectAction` on `{ op, access_owner, access_key, access_grants }` from `slot.access`; a caller who may not read it gets `op: "delete"`. A slot without `access` is projected as `upsert` with no cargo, and the client's byIds read decides. Trace 5 shows the projection for an owner and an outsider.
- **Lifecycle slots** are `LifecycleSlot = { entity_type: "scope" | "member" | "session_owner", entity_id, events: ("scope_added" | "scope_removed")[] }`, from `sync_outbox.events` in order. Lifecycle actions in the settle pages have the same shape with one event.
- **Composition of lifecycle entries** (after step 5 of 2.2):
  - `session_owner` with `entity_id = "session-owner:<C>"`: the last event decides. `scope_removed` takes conversation `C` out of the `user:` composition unless an `upsert` for `C` is newer in the same read (the caller became owner again); `scope_added` puts `C` in the byIds set.
  - `scope` events are applied after the commit, in position order, as `SCOPE_ADDED` and `SCOPE_REMOVED` machine events (section 5.3).
  - `member` events occur only in `team:` scopes, which the cutover retires; a settle read ignores them.

### 2.4 The byIds read before the commit

Before the settle commit the client runs one batched byIds read (the endpoints of `apps/web/hooks/sync-feed-rows.ts:35-80`, 300 ids per call) for:

1. every `upsert` without full cargo (thin, `partial`, `omitted` that the client derives from, pending slots, `scope_added`);
2. every `delete` (action or pending slot) of a held row;
3. every held row that the composition leaves out and another subscribed scope claims (section 6.4).

The commit then applies the composition with the byIds result. A row that byIds returns is upserted with the returned fields when those fields put it in a subscribed scope (section 6.4); otherwise it is removed. A row that byIds omits is removed with an exclude. A byIds failure keeps the settle result in memory and retries the byIds read with backoff; it counts as a failure (section 5.4) and never stamps. The byIds rows are newer than `Ts`, which is safe: later actions apply again.

### 2.5 Keyset pagination

`scopeSnapshot` never calls `.paginate()`. Each table of a scope kind has an index whose fields are fixed for that scope (section 3.2); the order inside one index value is `_creationTime`, then `_id`. A page runs:

```ts
const q = ctx.db
  .query(table)
  .withIndex(index, (q) => q.eq(field, value).gte("_creationTime", cursor.c));
for await (const row of q) {
  if (row._creationTime === cursor.c && cursor.s.includes(row._id)) continue;
  if (closesPage()) break; // section 2.6 limits, checked before adding a row
  add(row);
}
```

The next cursor holds the last row's `_creationTime` and every id returned with that `_creationTime`, including ids carried over from the previous cursor when the value did not change. A table that ends moves the cursor to `{ t: t + 1, c: 0, s: [] }`. A row that changes its index value between pages is a write after `T0`, and 2.2 step 5 corrects it. Trace 4 reads 130 docs in pages closed by a 2,000-byte cap and gets every row exactly once.

### 2.6 Page limits

| Table            | Rows per page | Reason                                     |
| ---------------- | ------------- | ------------------------------------------ |
| `docs`           | 12            | memory (`docs.ts:1434-1446`)               |
| `plans`          | 25            | heavy log fields                           |
| `tasks`          | 100           | enrichment reads (section 3.3)             |
| `projects`       | 100           |                                            |
| `conversations`  | 100           |                                            |
| `session_owners` | 100           | one conversation read each                 |
| `chat_messages`  | 100           | reactions, authors and threads of the page |

A page closes at the first of: the row limit; 512 KiB of returned JSON; 8 MiB of loaded documents (the sum of `JSON.stringify(doc).length` before stripping); 1,000 scanned documents (rows the window or access check skips count too). The limits are checked before a row is added, and a page always returns at least one row, so a page never ends inside a row. A single row larger than 512 KiB after stripping is returned as `{ _id, partial: true }`, and the client reads it through byIds before the commit (2.4).

## 3. Scope coverage, indexes, row shapes and reset

### 3.1 Schema and write-time stamping

- New indexes: `by_home_scope` on `["home_scope"]` for `tasks`, `docs`, `plans`, `projects` and `chat_messages`; `by_assignee` on `tasks` (`["assignee"]`); `by_user_id` on `session_owners` (`["user_id"]`). The existing `by_assignee_updated` and `session_owners.by_user` have mutable second fields and are not used for paging.
- `projects` gets `home_scope`: `dir:<team>` for a `team:` workspace, `user:<owner>` for a personal one, from the same `computeHomeScope`.
- `home_scope` is stamped on every insert, patch and replace of `tasks`, `docs`, `plans`, `projects` and `chat_messages`. The build pass adds `projects` to `HOME_SCOPE_WORK_TABLES` (`apps/server/convex/changeLog.ts`, at the stack tip), to `DERIVED_HOME_TABLES` (`lib/home-scope-derivation.ts`), and to `ScopeScopedCollection` and `rowHomeScope` (web `store/scope-row-home.ts`). `insertChatMessage` already stamps chat rows (`apps/server/convex/lib/chatRows.ts:9-20`).

### 3.2 Tables for each scope kind

The order is part of `SNAPSHOT_PROTOCOL`.

| Scope          | `table` values in order                                                                                                                           | Index and value                                                                                                                                                    |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `project:<id>` | `tasks`, `docs`, `plans`                                                                                                                          | `by_home_scope = project:<id>`                                                                                                                                     |
| `dir:<team>`   | `projects`, `tasks`, `docs`, `plans`                                                                                                              | `by_home_scope = dir:<team>`                                                                                                                                       |
| `user:<id>`    | `projects`, `tasks`, `docs`, `plans` (owned, any workspace); `assigned_tasks`; `conversations` (owned); `session_owners` (co-owned conversations) | `by_user_id = id` for owned rows; `tasks.by_assignee = id`; `conversations.by_user_id = id`; `session_owners.by_user_id = id`, each row returning its conversation |
| `channel:<id>` | `chat_messages`                                                                                                                                   | `by_home_scope = channel:<id>`, descending (section 3.4)                                                                                                           |

Access for every row: `canReadSyncScope` for the scope on each page, then `authorizedFor(accessStampFor(row))` with the caller's held keys for work rows and conversations (`checkConversationAccess` rules for conversations). Channel rows have no per-row check (section 4.2).

`user:<id>` covers exactly what `scopesForChange` fans to `user:<id>`: owned rows in every workspace, tasks assigned to `id`, and owned and co-owned conversations. Trace 6 shows that the `user:` log holds a team task, a personal task, a team doc without a project, and a teammate's task assigned to the owner, and that only the assignee index finds the last one.

### 3.3 Row shapes

A snapshot row is exactly the row that the table's byIds query returns, so a row that arrives by snapshot, by cargo refetch or by byIds has one shape:

| Table           | Shape                                                                                                                                                                                                                                    |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tasks`         | `taskWebList.webGetByIds`, built by `enrichTasks(ctx, rows, userId, { comments: false })`: `creator`, `assignee_info`, `plan`, `session_count`, `graph_status`, no `comments`, no `change_guide`. `comment_count` is a new stored field. |
| `docs`          | `docs.webGetByIds`: `stripDoc` (no `content`, `embedding`, `entries`), `display_title` for `plan_mode` docs, `author_name`, `author_image`, `author_username`, `plan_short_id`, `plan_status`.                                           |
| `plans`         | `plans.webGetByIds`: the stored row plus `active_agents` from `enrichPlansWithLiveness`, without the `PAYLOAD_DENYLIST` fields.                                                                                                          |
| `projects`      | `projects.webGetByIds`.                                                                                                                                                                                                                  |
| `conversations` | `inboxShelves.getInboxSessionsByIds`.                                                                                                                                                                                                    |
| `chat_messages` | `chat.messagesByIds` (section 4.4).                                                                                                                                                                                                      |

Enrichment reads are batched per page, never per row:

- `enrichTasks` already reads users and plans once per distinct id for the page.
- `graph_status` uses `readinessLookups` once per page.
- `comment_count` and `last_comment_at` are stored on the task and written by every comment insert and delete. A list row never reads comments.
- `enrichPlansWithLiveness` reads the live sessions once per page.

`comments` reaches the client only through `taskComments` (`useSyncTaskDetail`), and doc bodies only through `docDetails`.

### 3.4 Windows

- **Conversations in `user:`.** Page 0 fixes the window floor `w = now - 30 days` in the cursor. The `conversations` and `session_owners` tables return only conversations whose stamp (max of `updated_at`, `_creationTime`, `inbox_stashed_at`, `inbox_dismissed_at`) is at least `w`. The prune for conversations covers only held conversations whose local stamp is at least `w`; older held conversations are left to `admitUnheldSessions` (`apps/web/store/cacheRetention.ts:84-101`), which already evicts them. A held conversation with a stamp of at least `w` that the composition lacks is removed: its server stamp can only be newer, so it is in the window if it exists.
- **Chat messages.** `channel:` returns the newest 500 non-silent messages of the channel (`by_home_scope` descending on `_creationTime`); the cursor holds the count. The window floor is the `_creationTime` of the oldest returned message, sent in the last page. The prune covers only held messages of that channel with `_creationTime` at least the floor. Older messages are scrollback: `chat.listMessages` pages them, and a scrollback page replaces the held messages of that channel whose `created_at` is inside the page's range and whose `_creationTime` is below the floor. Log actions apply to every held message, inside or outside the window.

### 3.5 Reset, not backfill

There is no backfill and no `unavailable` gate. Old state is reset:

- The server data of the Swarm deployments is reset before the build ships, so every row has `home_scope` from its first write.
- The client discards old caches: `CACHE_SCHEMA_VERSION` (`apps/web/store/persistence/schema.ts:23`) goes up by one; the SQLite schema `VERSION` (`apps/web/store/persistence/sqlite/schema.ts:17`) goes up by one; the native cache drops its stored keys at the same version bump. A discarded cache also discards every `synclog:v1:*` cursor.

## 4. Channel scopes on the change log

### 4.1 Channel workspace keys and access

- A channel's `workspace` is one of: `public` (community), `team:<teamId>` (public and agent channels), `restricted:<teamId>:<channelId>` (private and DM channels). `chat.ts:1580,1934` write the new restricted form.
- One function decides channel access: `canReadChannel(ctx, userId, heldKeys, channel)`, in `apps/server/convex/chatAccess.ts`, used by `canAccessChannel` and by `canReadSyncScope`:
  - `public`: any signed-in user.
  - `team:<T>`: `heldKeys` has `team:<T>`, and `teamHasFeature(T, "chat")`, and the kind is `public` or `agents`.
  - `restricted:<T>:<C>`: `heldKeys` has `team:<T>`, `teamHasFeature(T, "chat")`, and one of: a `chat_channel_members` row; `kind === "dm"` and `hostsAnchorIn`; `runsAgentIn`.
  - any other key: no access.
- Nothing in that function reads `team_id`. The workspace access guard test covers it.

### 4.2 Stamps and projection of channel entities

- Tracked channel entities: `chat_messages` and `chat_reactions`. `scopesForChange` returns only `channel:<channelId>` for both.
- The access stamp of a channel entity is `{ access_owner: <author user id>, access_key: "channel:<channelId>" }`.
- `projectAction` does not call `authorizedFor` for an entity type in `CHANNEL_ENTITIES`; it returns the row with its cargo, because `getRange` and `scopeSettle` already passed `canReadSyncScope` for that channel scope. A channel entity never fans to another scope, so no other path projects it.

### 4.3 What each chat write emits

| Write                                  | Actions in `channel:<id>`                                                                                                                                                   |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| message insert, edit, tombstone        | `upsert` of the message with cargo (a tombstone carries `deleted_at`)                                                                                                       |
| message becomes silent, or hard delete | `delete` of the message                                                                                                                                                     |
| silent row becomes visible             | `upsert` with full cargo                                                                                                                                                    |
| reaction insert or delete              | `upsert` or `delete` of the `chat_reactions` row (its own slot)                                                                                                             |
| thread reply                           | the reply's own action only. The client refreshes the root's thread summary with one `chat.messagesByIds` call per apply for the roots of the applied replies (section 4.4) |

A message write costs one outbox slot write and one scheduled drain in its transaction, then one head patch, one action write and one slot patch in the drain. Reactions and replies never patch a shared slot, so concurrent reactions or replies on one root do not conflict.

A channel head bump wakes the `getHeads` query of the chunk that holds that channel (at most 16 scopes). This replaces the live `chat.listMessages` subscription for a followed channel, which re-ran on every message too.

### 4.4 `chat.messagesByIds`

```ts
chat.messagesByIds({ ids: Id<"chat_messages">[] /* at most 100 */ }) => {
  messages: ChatMessageRow[];     // readable, not silent; tombstones and closed
                                  // agent placeholders included
  reactions: ChatReactionRow[];   // every reaction of those messages
  authors: { _id, name, is_bot }[];
  threads: ChatThreadSummaryRow[];// for the roots among the ids (threadSummariesFor)
  missing: Id<"chat_messages">[]; // ids not returned
}
```

The client applies a reply: replaces the held `chatReactions` rows whose `message_id` is in `ids` with the returned set (each row it drops gets an exclude, so the disk delete is allowed); upserts `chatThreadSummaries`; removes `missing` ids with an exclude. The snapshot `ChatExtra` for a page has the same `reactions`, `authors` and `threads` fields.

## 5. Client scope machine

### 5.1 Entry for each scope

`scopeMachine[scope]`:

| Field        | Meaning                                                                                                  |
| ------------ | -------------------------------------------------------------------------------------------------------- |
| `state`      | one of 5.2                                                                                               |
| `attempt`    | `"<epoch>.<windowId>.<hostEpoch>.<counter>"`; a new one for every `refilling`, `backfilling` and restart |
| `v`          | `SNAPSHOT_PROTOCOL` of the attempt                                                                       |
| `anchor`     | `snapshotPosition` of page 0                                                                             |
| `page`       | next `SnapshotCursor`, or the next settle `from`                                                         |
| `latestHead` | the highest pushed head seen, kept in every state                                                        |
| `fails`      | consecutive failures                                                                                     |
| `retryAt`    | earliest time of the next request                                                                        |
| `denyUntil`  | end of the deny window after a revocation                                                                |

Memory only, never persisted or replicated: `seen` and the settle actions of the attempt, `startSeq` (6.1). `counter` is window-global and grows; it resets only with `epoch` at sign-out. `hostEpoch` grows on every role change of the window (5.5).

The cursor is `syncMeta["synclog:v1:<scope>"]`, persisted and replicated in the same commit as the rows it covers (6.2).

### 5.2 States

`not_subscribed`, `subscribing`, `backfilling`, `refilling`, `settling`, `live`, `breaker`, `evicted`, `revoked`.

### 5.3 State-by-event table

"Stale" means: the reply's `attempt` is not the entry's, or the window's role or `hostEpoch` changed since the request. A stale reply is dropped in every state with no other effect. "Restart" means: new attempt, `page` = first snapshot cursor, empty `seen`, `fails = 0`, state `refilling`, request page 0. Every reply with `status: "ok"` sets `fails = 0`.

| State                                  | Event                                              | Guard                                                                                                                                      | Next                      | Effects                                                                                                                                                                                      |
| -------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `not_subscribed`                       | `SUBSCRIBE`                                        | candidate, not denied                                                                                                                      | `subscribing`             | add to `active` and a chunk                                                                                                                                                                  |
| any active                             | `HEAD(a=1)`                                        | scope present                                                                                                                              | (rows below)              | `latestHead = max(latestHead, position)` before anything else                                                                                                                                |
| any active                             | `HEAD(a=1)`                                        | `v` differs from the entry's `v` in `refilling` or `settling`                                                                              | `refilling`               | Restart with the new `v`                                                                                                                                                                     |
| `subscribing`                          | `HEAD(a=1)`                                        | cursor null, `floor = 0`, `position > 0`                                                                                                   | `backfilling`             | new attempt; `getRange(from 0)`                                                                                                                                                              |
| `subscribing`                          | `HEAD(a=1)`                                        | cursor null, `floor > 0`                                                                                                                   | `refilling`               | Restart                                                                                                                                                                                      |
| `subscribing`                          | `HEAD(a=1)`                                        | cursor null, `position = 0`                                                                                                                | `live`                    | stamp cursor 0 and `syncLogScopeStamps`                                                                                                                                                      |
| `subscribing`                          | `HEAD(a=1)`                                        | cursor set, `floor > cursor`                                                                                                               | `refilling`               | Restart                                                                                                                                                                                      |
| `subscribing`                          | `HEAD(a=1)`                                        | cursor set, `floor <= cursor < position`                                                                                                   | `backfilling`             | new attempt; `getRange(from cursor)`                                                                                                                                                         |
| `subscribing`                          | `HEAD(a=1)`                                        | cursor set, `position <= cursor`                                                                                                           | `live`                    | none                                                                                                                                                                                         |
| `live`                                 | `HEAD(a=1)`                                        | `floor > cursor`                                                                                                                           | `refilling`               | Restart                                                                                                                                                                                      |
| `live`                                 | `HEAD(a=1)`                                        | `floor <= cursor < position`                                                                                                               | `backfilling`             | new attempt; `getRange(from cursor)`                                                                                                                                                         |
| `live`                                 | `HEAD(a=1)`                                        | `position <= cursor`                                                                                                                       | `live`                    | none; the same entry object                                                                                                                                                                  |
| `backfilling`                          | `HEAD(a=1)`                                        | `floor > cursor`                                                                                                                           | `refilling`               | Restart                                                                                                                                                                                      |
| `refilling`, `settling`                | `HEAD(a=1)`                                        | `v` unchanged                                                                                                                              | unchanged                 | only `latestHead`                                                                                                                                                                            |
| `backfilling`                          | `RANGE(ok)`                                        | not stale, `from = cursor`                                                                                                                 | `backfilling` or `live`   | byIds read (2.4 items 1 and 2), then one commit: apply, stamp `cursor = nextFrom`. Next: `backfilling` when `hasMore` or `latestHead > nextFrom`; else `live` and stamp `syncLogScopeStamps` |
| `backfilling`                          | `RANGE(resync)`                                    |                                                                                                                                            | `refilling`               | Restart                                                                                                                                                                                      |
| `backfilling`                          | `RANGE(authorized: false)`                         |                                                                                                                                            | `revoked`                 | Revoke                                                                                                                                                                                       |
| `backfilling`                          | `RANGE(failed)` or `BYIDS_FAILED`                  | `fails + 1 < 5`                                                                                                                            | `backfilling`             | `fails + 1`, `retryAt = now + backoff`; cursor unchanged                                                                                                                                     |
| `refilling`                            | `PAGE(ok)`                                         | not stale, `next` not null                                                                                                                 | `refilling`               | upsert rows (6.1), add ids to `seen`, record `anchor` and `v` on page 0, advance `page`; no prune, no stamp                                                                                  |
| `refilling`                            | `PAGE(ok, done)`                                   | not stale                                                                                                                                  | `settling`                | as above; `page = anchor`; request `scopeSettle`                                                                                                                                             |
| `refilling`                            | `PAGE(restart)`                                    |                                                                                                                                            | `refilling`               | Restart with the reply's `v`                                                                                                                                                                 |
| `refilling`                            | `PAGE(revoked)`                                    |                                                                                                                                            | `revoked`                 | Revoke                                                                                                                                                                                       |
| `refilling`                            | `PAGE(failed)`                                     | `fails + 1 < 5`                                                                                                                            | `refilling`               | retry the same page after backoff                                                                                                                                                            |
| `settling`                             | `SETTLE(ok, last: false)`                          | not stale                                                                                                                                  | `settling`                | keep the actions in memory; `page = nextFrom`; request the next page                                                                                                                         |
| `settling`                             | `SETTLE(ok, last: true)`                           | not stale                                                                                                                                  | `backfilling` or `live`   | byIds read (2.4), then one commit: composition (2.2, 2.3), prune (6.2 to 6.4), stamp `cursor = head`. `backfilling` when `latestHead > head`; else `live` and stamp `syncLogScopeStamps`     |
| `settling`                             | `SETTLE(resync)` or `SETTLE(restart)`              |                                                                                                                                            | `refilling`               | Restart                                                                                                                                                                                      |
| `settling`                             | `SETTLE(busy)`, `SETTLE(failed)` or `BYIDS_FAILED` | `fails + 1 < 5`                                                                                                                            | `settling`                | retry from `page` (not from `anchor`) after backoff                                                                                                                                          |
| `settling`                             | `SETTLE(revoked)`                                  |                                                                                                                                            | `revoked`                 | Revoke                                                                                                                                                                                       |
| `backfilling`, `refilling`, `settling` | any failure                                        | `fails + 1 = 5`                                                                                                                            | `breaker`                 | keep the cursor; drop the attempt                                                                                                                                                            |
| `breaker`                              | `COOLDOWN_ELAPSED`                                 | 5 minutes, or the network came back, or the page became visible                                                                            | `refilling`               | Restart, then `fails = 4` (half open): one more failure opens the breaker again                                                                                                              |
| any                                    | `HEADS(a=0)`, loading, or error                    |                                                                                                                                            | unchanged                 | no sweep, revoke or stamp                                                                                                                                                                    |
| any active                             | `MISSING_IN_SWEEP`                                 | chunk `a=1`; `h[i] === null` for this scope's index                                                                                        | `revoked`                 | Revoke                                                                                                                                                                                       |
| any active                             | `SCOPE_REMOVED(team T)`                            | the scope is `dir:T`, `channel:` with workspace `team:T` or `restricted:T:*`, or `project:P` whose held project row has workspace `team:T` | `revoked`                 | Revoke                                                                                                                                                                                       |
| any                                    | `SCOPE_ADDED(team T)`                              |                                                                                                                                            | unchanged                 | recompute candidates; `SUBSCRIBE` follows                                                                                                                                                    |
| any active                             | `EVICT`                                            | not a candidate after the grace window, or budget                                                                                          | `evicted`                 | drop the attempt; Evict                                                                                                                                                                      |
| `evicted`                              | `SUBSCRIBE`                                        | candidate                                                                                                                                  | `subscribing`             | as `not_subscribed`                                                                                                                                                                          |
| `revoked`                              | `SUBSCRIBE`                                        | `denyUntil` passed, or the denial was cleared                                                                                              | `subscribing`             | tombstone stays until an authorized head                                                                                                                                                     |
| `subscribing`                          | `HEAD(a=1)` with a tombstone                       | scope present (`h[i] !== null`)                                                                                                            | as the `subscribing` rows | clear the tombstone and its excludes first                                                                                                                                                   |
| `revoked`                              | `LATE_COMMIT`                                      | tombstone present                                                                                                                          | `revoked`                 | the commit gate drops the write                                                                                                                                                              |
| any active                             | `DEMOTED`                                          | role left `host`                                                                                                                           | unchanged                 | drop attempts and `seen`; adopt the host's replicated state                                                                                                                                  |
| any                                    | `PROMOTED`                                         | role became `host`                                                                                                                         | see effects               | 6.5 promotion steps; then per scope: tombstone → `revoked`; no cursor or `floor > cursor` → Restart; else `backfilling` from the cursor                                                      |
| any                                    | `HYDRATED_FROM_DISK`                               | boot                                                                                                                                       | `subscribing`             | rows, cursors, tombstones and deferrals from disk; attempts never restored                                                                                                                   |
| any                                    | `LEGACY_TEAM_CURSOR_FOUND`                         | `synclog:v1:team:<id>`                                                                                                                     | unchanged                 | delete the key                                                                                                                                                                               |
| any                                    | `SIGN_OUT` or account switch                       |                                                                                                                                            | `not_subscribed`          | epoch + 1, counter 0; clear every entry, cursor, row, deferral and mark                                                                                                                      |

**Revoke**: purge the parent and detail rows of the scope on this window, open details and protected rows included; plant the tombstone and excludes; clear the cursor and `syncLogScopeStamps`; remove the scope from `active` and its chunk; set `denyUntil`; persist the tombstone; publish `scopeRemoval` with `reason: "revoked"` (6.5).

**Evict**: remove the clean rows of the scope that no other subscribed scope claims (6.4); defer the protected ones (6.3); clear the cursor and `syncLogScopeStamps`; persist; publish `scopeRemoval` with `reason: "evicted"`.

### 5.4 Failures, backoff and the breaker

A failure is any non-`ok` reply other than `revoked`, `resync` and `restart`, a network error, a timeout (30 s), or a byIds failure before a commit. Backoff: 1, 2, 4, 8, 16 s with 20% jitter. The fifth consecutive failure opens the breaker. In the model (`ScopeSync.tla`), a `busy` reply is a failure, and the configuration `scope-sync-no-breaker-cooldown` shows that the scope never settles when the breaker cannot close.

### 5.5 Roles

- The machine runs on the window whose `syncRole` is `host`, elected or solo.
- `hostEpoch` grows on every `setRole` call. A reply is stale when the window's `hostEpoch` differs from the one in its attempt.
- Every scope commit to disk takes the Web Lock `codecast-scope-commit:<CACHE_SCHEMA_VERSION>:<principalId>` and reads the persisted cursor of the scope inside it. The commit writes only when its cursor is at least the persisted one, or when it is a refill commit with a newer attempt counter; otherwise it drops its result and the scope goes back to `subscribing` from disk. Two hosts that overlap (solo and elected) therefore never move a persisted cursor backward or write rows under another window's cursor.
- `DEMOTED` fires when `onSynced(true)` demotes a solo window (`sync-replication.ts:678-691`), and on `stopSyncReplication`.

## 6. Removal, persistence, replication and protection

### 6.1 Snapshot pages and other live scopes

The store keeps `logApplySeq`, a window counter that grows with each log commit, and `lastLogApply: Map<rowKey, number>`, the counter of the last log commit that wrote the row (memory only, at most 10,000 entries, least recently written dropped first, cleared at sign-out). An attempt records `startSeq = logApplySeq` when it begins. A snapshot page upsert skips a row with `lastLogApply[row] > startSeq`: another scope's log wrote it after this attempt began and keeps it current.

### 6.2 Persistence

Every removal by a scope (a prune, a log or settle delete, an eviction, a revocation) is authoritative on disk:

- **Delete ledger.** `apps/web/store/idb-collection-diff.ts` gets `noteAuthorizedDeletes(key, ids)` and an `authorizedDeletes: Map<string, Set<string>>`. `deleteAllowed` also returns true for an id in it; the writer clears the ids after their write commits. It never touches `landedSnapshots` or `snapshotDrops`, so other scopes' cached rows stay on disk at boot. Dexie (`collection-writer.ts`), SQLite (`sqlite/collections.ts`) and the native cache (`idb-cache.native.ts`) all call the same `deleteAllowed`.
- **One transaction.** A scope commit is written by a new `writeScopeCommit(patches, state, scopeKeys)` in `collection-writer.ts`: one Dexie `rw` transaction over the affected tables and `db.meta`, writing the rows and the `synclog:v1:<scope>` entries of `syncMeta` together. It bypasses `holdLivenessSyncMeta` for those keys only; the liveness lane keeps every other `syncMeta` key. SQLite already writes one call in one transaction (`sqlite/collections.ts:207-214`). The native cache writes the rows first and the cursor after them, so a crash leaves the cursor behind its rows, which the log repairs.
- A follower never writes the disk.

Model: `ScopeReplica.tla`, configuration `scope-replica-no-persist-prune`.

### 6.3 Protections and deferred removals

A row is protected on a window when any of these is true on that window:

- a `pending` lock (`field` or `include`) on `key:id` or on its detail key (`docDetails:id`, `taskComments:id`);
- `_protectedOutboxRows()` holds `key:id` or its detail, or `_isOutboxProtectionReady()` is false;
- `isProtectedChatState(row)`;
- the id is a stub id (`temp_`, `team-stub-`, `chatstub-`, `projstub-`);
- `holdsUnsentComment(taskComments[id])`.

A removal that hits a protected row is **deferred**:

- **Storage.** `deferredRemovals: Map<rowKey, { scope, reason, cursor }>` is a per-window store slice, classified `local` for replication. The host persists it in its own meta key `scopeDeferredRemovals`, written in the same transaction as the commit. It is never a field on the row, so it never rides a tee, a `mut`, a cargo merge or an `altKey` supersede. A follower keeps its map in memory.
- **Release.** A new engine hook `_setProtectionReleased(callback)` calls back with the row keys whose protection may have cleared. The engine calls it after `releaseRefusedLocks` (`middleware.ts:1292-1351`, the permanent rejection path), after `applyReceiptRejection` (`:1359-1404`), in `retireOutboxEntry` (`:1217-1236`), at every `activeOutboxRowsById.delete`, and when the store removes a `pending` lock. The callback runs `applyDeferredRemovals(keys)`: each deferred row with no remaining protection is removed, persisted (6.2) and published (6.5).
- **Sweep.** A second hook `_setProtectionReady(callback)` fires when `_isOutboxProtectionReady()` turns true. It runs `applyDeferredRemovals` over every deferred row. At boot this also clears a persisted deferral that protected another window's write: each window has its own outbox, so the reloaded window applies the removal unless its own write protects the row, and a row that its own outbox replays but the disk no longer holds keeps a deferral.
- **Cancel.** An upsert of a deferred row (log, settle or byIds) clears its deferral.

Model: `ScopeReplica.tla`, actions `Ack` and `Reload`; configurations `scope-replica-no-dirty-protect` and `scope-replica-no-follower-protect`.

### 6.4 Rows that two subscribed scopes claim

- **Settle prune.** A held row that the composition of `S` lacks and whose local fields put it in another subscribed scope goes into the byIds read of 2.4. Returned with fields that put it in a subscribed scope: upsert (it moved). Returned otherwise, or omitted: remove.
- **Log delete.** Every `delete` from `getRange` or `scopeSettle` goes through the same byIds read and the same rule. A delete never removes a row directly.
- **Eviction.** Skips a row that another subscribed scope claims. That scope keeps it current.
- "Fields put it in a subscribed scope" means `scopesForChange(table, scopeOfRow(row))`, computed by the shared pure function on the row's fields, intersected with `scopeSubscriptions.active`.

Model: `ScopeOverlap.tla` (one row in two followed scopes, moves and deletes), configurations `scope-overlap-no-prune-byids` (the mutual-skip deadlock) and `scope-overlap-no-delete-byids` (the move-delete race).

### 6.5 `scopeRemoval` replication

`ReplicationUpdate` in `platform/packages/engine/src/replication.ts` gets a second `kind`:

```ts
{ key: string;                 // store collection, e.g. "tasks"
  kind: "scopeRemoval";
  ids: string[];               // one update per key per commit
  scope: string;
  reason: "deleted" | "moved" | "evicted" | "revoked";
  cursor: number | null }      // the scope cursor after the commit; null for evicted and revoked
```

- **Publish.** The host commit calls `host.publish([...scopeRemovals])` after its disk transaction, then lets `host.tee` send the commit's other patches; it strips the removed ids from the tee with the same exclusion that `withoutEvictionPatches` uses, so a follower sees each removal once. The host publishes a removal also for a row it keeps under its own deferral.
- **Snapshot.** `sendSnapshot` gets an option `omit(key, id)`; the host passes its deferred rows, and sends one `scopeRemoval` per key for them after the snapshot chunks.
- **Follower apply.** `_applyScopeRemovals(update)` removes each id unless it is protected on the follower (6.3, the same checks as `computePurgeSet` in web `store/scope-subscription-candidates.ts`), in which case it records a follower deferral. `reason: "revoked"` ignores protections and drops open details too. The follower never stamps a cursor from this update; `syncMeta` replicates as before.
- **Promotion.** A promoted window first applies every persisted tombstone to its own store (purge and revoke-publish), then writes its whole store, its deferrals and its cursors to disk in one transaction under the scope-commit lock, then serves. Model: `Failover` in `ScopeReplica.tla`, configuration `scope-replica-no-promote-tombstone`.
- A host reload of a revoked scope publishes the revocation again.

### 6.6 An open row that the server deleted or moved out

- When a removal (any reason except `revoked`) hits a row whose detail is open on the window, the client keeps the detail and runs one single-id byIds read of the row.
- Returned: the mark is `moved`, with `movedTo` (the row's new home scope) and an "Open in new location" action that opens the row's canonical page.
- Omitted: the mark is `deleted`.
- The mark lives in `detailMarks: Record<rowKey, { mark: "deleted" | "moved"; movedTo?: string }>`, a per-window slice classified `local`, not persisted.
- A marked detail is read-only: every `action()` that writes the row checks `detailMarks` and refuses the write before its draft.
- Closing the detail drops the detail row and the mark. An upsert of the row clears the mark.
- A revocation drops the open detail without a mark.

Model: `DetailHonest` in `ScopeReplica.tla`; configurations `scope-replica-no-detail-probe` and `scope-replica-no-follower-pinned-purge`.

## 7. Heads wire format

Request: `getHeads({ scopes })`, at most 16 scopes per chunk and 64 in all. Reply, aligned with the request:

```json
{ "a": 1, "v": 1, "h": [[1000000000, 999000000], null] }
```

- `a`: 1 when the caller is signed in, else 0 (and `h` is empty).
- `v`: `SNAPSHOT_PROTOCOL`.
- `h[i]`: `[position, floor]` for `scopes[i]`, or `null` when the caller may not read that scope.
- `resolveHeadsScopes` returns one entry per input index in input order, with no filtering and no dedupe; a duplicate scope gets its answer twice. It throws above 64.
- Each chunk keeps the exact `scopes` array it sent with its reply, and pairs `h[i]` with `scopes[i]`.

Size: 25 bytes for one scope at position 1; 42 bytes at position 1,000,000,000 with floor 999,000,000. The budget in `apps/web/perf/sync-budgets.ts` stays 96 bytes; the probe (`apps/web/scripts/sync-probe.ts`) changes with the format.

## 8. Single-writer source guard

A guard test in the web store (`web/store/__tests__/scope-machine.guard.test.ts`) scans the production `.ts` and `.tsx` files of `apps/web` (with `scripts` and `perf`), `apps/mobile`, `packages` and `platform/packages/engine`. It fails on any of these outside the executor file:

1. A dot or bracket assignment or `delete` of `scopeMachine`, `scopeSubscriptions`, `scopeRevocations`, `syncLogScopeStamps`, `deferredRemovals` or `detailMarks`, or of a field of `scopeSubscriptions` other than `viewScopes` and `peerViews`.
2. `setState(...)` whose object names one of those keys, literally or as a shorthand.
3. `recordSyncMeta` or `clearSyncMeta` with a `synclog:` literal or template, a scope key helper call (`scopeMetaKey`, `syncLogScopeMetaKey`, `scopeMachineMetaKey`), or any variable in a file that imports one of those helpers.
4. `syncMeta[...] =` or `delete ...syncMeta[...]` with any key.
5. `syncTable("syncMeta", ...)`, or `setState` with `syncMeta`.

Allowed, by file and function name (the guard checks both):

- `scope-subscription-machine.ts`: everything.
- `inboxStore.ts`: the `recordSyncMeta` and `clearSyncMeta` definitions, which reject a `synclog:` key at run time; `clearProtectedInboxMemory`; `applyDeferredRemovals` and `_applyScopeRemovals` for `deferredRemovals` and `detailMarks`.
- `sync-replication.ts`: the replicated commit that applies `syncMeta` through `applyUpdatesToStore`.
- `inbox-hydration.ts`: the boot merge, which sends `HYDRATED_FROM_DISK` for each scope cursor it loads and never merges a cursor that the machine deleted after boot began.
- The view slice functions for `viewScopes` and `peerViews`.

## 9. Census of scope state writers

Paths starting with `web/` are relative to `apps/` at c787cbf59. That commit's code is the same as at 858666c0c; only this document and the models differ.

| Site                                                                              | Key                                         | How                                              | Role     | Disposition                                                                                                     |
| --------------------------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------------ | -------- | --------------------------------------------------------------------------------------------------------------- |
| `web/store/slices/scope-subscription-machine.ts:626-654`                          | `scopeMachine[scope]`                       | assign, rollback                                 | host     | executor; keep                                                                                                  |
| `web/store/slices/scope-subscription-machine.ts:667-683`                          | `syncMeta` cursor, legacy team key          | whole-object replace, `delete`                   | host     | executor; keep                                                                                                  |
| `web/store/slices/scope-subscription-machine.ts:410-418`                          | `syncMeta` cursor, `syncLogScopeStamps`     | `delete`                                         | host     | executor; keep                                                                                                  |
| `web/store/slices/scope-subscription-machine.ts:501-542`                          | `scopeSubscriptions` active, chunks, denied | spread                                           | host     | executor; keep                                                                                                  |
| `web/store/slices/scope-subscription-machine.ts:571-576,726-744`                  | `scopeRevocations`, `pending`, `denied`     | assign, `delete`                                 | host     | executor; keep                                                                                                  |
| `web/store/slices/scope-subscription-slice.ts:133`                                | `scopeSubscriptions`                        | `= result.state`                                 | host     | move: the reconcile sends `SUBSCRIBE` and `EVICT` only                                                          |
| `web/store/slices/scope-subscription-slice.ts:183-187,478-484`                    | rows                                        | purge outside an event                           | host     | delete; eviction runs only from `EVICT`                                                                         |
| `web/store/slices/scope-subscription-slice.ts:41,92,621-643`                      | `scopeRevocations`, `pending`               | assign                                           | both     | move into the executor; the follower path calls the executor                                                    |
| `web/store/slices/scope-subscription-slice.ts:406,422,705-717`                    | `scopeViewTargets`, `peerViews`             | assign, spread                                   | both     | allowed (view inputs)                                                                                           |
| `web/store/slices/scope-subscription-slice.ts:720-749`                            | `pending`; `purgeTeamScopeRows`             | `delete`                                         | none     | delete (no production caller)                                                                                   |
| `web/store/inboxStore.ts:12736-12769`                                             | any `syncMeta[key]`                         | `recordSyncMeta`                                 | host     | keep; reject `synclog:` keys                                                                                    |
| `web/store/inboxStore.ts:11153-11157`                                             | `syncMeta`, `syncLogScopeStamps`            | `clearSyncMeta`                                  | none     | reject `synclog:` keys                                                                                          |
| `web/store/inboxStore.ts:10142-10174`                                             | rows                                        | `_applyReplicatedRemovals` (partial protections) | follower | keep for plain removes; scope removals use `_applyScopeRemovals` (6.5)                                          |
| `web/store/inboxStore.ts:14220-14225`                                             | `syncLogScopeStamps`                        | raw `set()`                                      | host     | move into the executor                                                                                          |
| `web/store/inboxStore.ts:14789`                                                   | every key                                   | `setState(reset)` in `clearProtectedInboxMemory` | both     | keep; `SIGN_OUT` runs first (callers `web/store/principalBoundary.ts:28`, `web/hooks/useCodecastSignOut.ts:23`) |
| `web/store/sync-replication.ts:447-479`                                           | whole `syncMeta`                            | `syncTable("syncMeta", singleton)`               | follower | keep as the replicated commit                                                                                   |
| `web/store/sync-replication.ts:651-724`                                           | role, IDB writer                            | solo fallback, demotion, promotion               | both     | change: bump `hostEpoch`, send `DEMOTED` and `PROMOTED` (5.5, 6.5)                                              |
| `web/store/sync-replication.ts:711-719`                                           | tee                                         | `withoutEvictionPatches`                         | host     | change: strip scope removals and publish them (6.5)                                                             |
| `web/store/inbox-hydration.ts:398`                                                | `syncMeta` and more                         | `setState(updates)`                              | both     | keep; send `HYDRATED_FROM_DISK`                                                                                 |
| `web/store/idb-collection-diff.ts:40-126`                                         | disk delete gate                            | `deleteAllowed`, snapshot ledger                 | host     | change: add the authorized-delete ledger (6.2)                                                                  |
| `web/store/persistence/collection-writer.ts:81-232`                               | Dexie rows, `syncMeta`                      | per-table transactions, liveness lane            | host     | change: `writeScopeCommit` (6.2)                                                                                |
| `web/store/persistence/idb-liveness-lane.ts:165-263`                              | `syncMeta`                                  | deferred flush                                   | host     | change: exclude scope cursor keys handled by `writeScopeCommit`                                                 |
| `web/store/persistence/sqlite/collections.ts:151-216`                             | SQLite rows, `syncMeta`                     | one transaction, `deleteAllowed`                 | host     | change: use the ledger                                                                                          |
| `web/store/idb-cache.native.ts:254-318`                                           | native rows, `syncMeta`                     | no transaction                                   | host     | change: ledger; rows before cursor                                                                              |
| `web/store/scope-row-home.ts:1-60`                                                | none (reader)                               | `rowHomeScope`                                   | both     | change: add `projects` (3.1)                                                                                    |
| `web/store/persistence/schema.ts:23`, `web/store/persistence/sqlite/schema.ts:17` | cache versions                              | constants                                        | both     | bump (3.5)                                                                                                      |
| `platform/packages/engine/src/replication.ts:20-45`                               | `ReplicationUpdate`                         | type                                             | both     | change: `scopeRemoval` (6.5)                                                                                    |
| `platform/packages/engine/src/replicationRuntime.ts:110-183`                      | `sendSnapshot`, tee shadow                  | snapshot, evictions                              | host     | change: `omit` option (6.5)                                                                                     |
| `platform/packages/engine/src/middleware.ts:1217-1404,2422-2480`                  | protections                                 | rejection and retire paths                       | both     | change: `_setProtectionReleased`, `_setProtectionReady` (6.3)                                                   |
| `web/scripts/inbox-log-probe.ts:52`, `web/scripts/sync-probe.ts:91-93`            | `syncMeta` cursor                           | `recordSyncMeta(scopeMetaKey(...))`              | probe    | go through `transitionScope`                                                                                    |
| `web/hooks/use-sync-change-feed.ts`, `web/hooks/use-scope-subscriptions.ts`       | through `transitionScope` and slice actions | events                                           | host     | keep                                                                                                            |

Changes to `platform/packages/engine` follow the vendored-package steps in `CLAUDE.md` (change, `scripts/vendor-platform.sh --test`, `--write-manifest`).

## 10. Observed traces

`apps/server/convex/interest-scope-sync.trace.test.ts` runs the real Convex handlers with `convex-test`. The fixture has one team with an owner and a teammate, an outsider, two projects, 6 tasks, 130 docs and 5 plans in the main project, one task in the other project, a personal task, a team doc without a project, a teammate's task, and one channel. The drain runs only when the test calls `syncOutbox.drain`. The keyset reader and the settle reader in the test are references for sections 2.3 to 2.5; they read by `_creationTime` with a `home_scope` filter, the order that `by_home_scope` will give.

| #   | Test                                                   | What it shows                                                                                                                                                                                                |
| --- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | a save opens an outbox slot at position 0              | the slot has position 0; the head moves only when the drain runs                                                                                                                                             |
| 2   | a task moved between keyset pages                      | the pages keep a task that moved out and miss one that moved in; the paged settle with pending slots is exact before the drain, the range alone is not; after the drain, a settle of 1-action pages is exact |
| 3   | a doc deleted after its page                           | 11 keyset pages of 12 docs keep the deleted doc; the settle read removes it                                                                                                                                  |
| 4   | keyset pages that close at a byte cap                  | pages closed at 2,000 bytes return all 130 docs once each                                                                                                                                                    |
| 5   | the settle read projects actions and pending slots     | the owner gets upserts; an outsider gets deletes for the same actions and pending slot                                                                                                                       |
| 6   | the user scope log holds owned rows and assigned tasks | the `user:` log holds a team task, a personal task, a team doc and a teammate's task assigned to the owner; only the assignee index finds the last one                                                       |
| 7   | a team row without a project fans to its dir scope     | the `dir:` log and the `dir:` keyset read agree; `projects` rows carry no `home_scope` today                                                                                                                 |
| 8   | chat messages never reach the change log               | 9 messages, each with `home_scope = channel:<id>`, and no actions, slots or head for the channel                                                                                                             |
| 9   | the heads reply grows with the digits of its positions | each digit adds one byte                                                                                                                                                                                     |

Run: `cd apps/server && bun test convex/interest-scope-sync.trace.test.ts`. The build pass replaces the references with `syncLog.scopeSnapshot`, `syncLog.scopeSettle` and `by_home_scope`, and adds the channel traces of section 12.

## 11. TLA+ models

Three models compose. `ScopeReplica` takes the settle commit as one atomic exact step, which `ScopeSync` proves (`RefillExact`); `ScopeOverlap` takes a settle as exact for the same reason.

**`tests/models/ScopeSync.tla`: the refill protocol of one followed scope.** It models:

- rows that move between the followed scope A and another scope B, or are deleted;
- the outbox drain assigning positions late, with coalescing;
- retention raising the floor;
- revocation and restoration of access;
- head pushes and `latestHead`;
- two snapshot pages with the anchor, then settle pages: one action per page while two remain, and the last page with pending slots, `busy` above `PendCap`, `resync` and the head;
- `backfilling` range replies, all replies in flight, fenced by attempt and account epoch;
- host changes (failover or reload), sign-out to an account without access, eviction and resubscription;
- failures, the breaker and the half-open cooldown;
- liveness with weak fairness on the protocol steps.

**`tests/models/ScopeReplica.tla`: the stores of one scope across two windows and the disk.** It models:

- exact host commits as `up`, `del` or `prune`, persisted with the cursor and replicated as authoritative decisions;
- follower protections, deferred removals persisted apart from the row, and acks (accepted or rejected writes);
- reload with outbox replay and the deferral sweep;
- failover with the promoted window's disk write and tombstone application;
- revocation purge across windows, eviction and resubscription;
- the open detail with the probe.

**`tests/models/ScopeOverlap.tla`: one row in two followed scopes.** It models moves, deletes, retention, log applies and settles, with the byIds rule of 6.4.

Every behavior is bounded by a budget of environment events: 3 for `ScopeSync` safety, 2 for its liveness, 5 for `ScopeReplica`, 4 for `ScopeOverlap`. The largest configuration has 173,014 states. The whole model job, all models in the repository included, takes 96 s locally.

| Configuration                            | Guard removed                                               | Result                                                                                 |
| ---------------------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `scope-sync`                             | none                                                        | `RefillExact`, `LiveExact`, `NoCrossAccount`, `RevokedGone` hold                       |
| `scope-sync-liveness`                    | none                                                        | `Converges` holds                                                                      |
| `scope-sync-no-attempt-fence`            | accept a reply of an earlier attempt                        | `RefillExact` fails                                                                    |
| `scope-sync-no-pending-in-settle`        | last settle page without pending slots                      | `RefillExact` fails                                                                    |
| `scope-sync-no-floor-restart`            | settle on after the floor passed the anchor                 | `RefillExact` fails                                                                    |
| `scope-sync-no-epoch-fence`              | accept a reply of the previous account                      | `NoCrossAccount` fails                                                                 |
| `scope-sync-no-latest-head`              | drop head pushes in `settling` and `backfilling`            | `Converges` fails: a write that drains during a read stays stranded                    |
| `scope-sync-no-breaker-cooldown`         | the breaker never closes                                    | `Converges` fails                                                                      |
| `scope-replica`                          | none                                                        | `LiveExact`, `FollowerSynced`, `NoLostLocalWrites`, `DetailHonest`, `RevokedGone` hold |
| `scope-replica-no-persist-prune`         | prune kept on disk                                          | `LiveExact` fails after a reload                                                       |
| `scope-replica-no-replicate-removal`     | prune not replicated                                        | `FollowerSynced` fails                                                                 |
| `scope-replica-no-follower-protect`      | follower removes its dirty row                              | `NoLostLocalWrites` fails                                                              |
| `scope-replica-no-dirty-protect`         | host removes its dirty row                                  | `NoLostLocalWrites` fails                                                              |
| `scope-replica-no-detail-probe`          | mark every removed open row "deleted"                       | `DetailHonest` fails for a moved row                                                   |
| `scope-replica-no-follower-pinned-purge` | a follower keeps its open detail on a replicated revocation | `RevokedGone` fails after a failover                                                   |
| `scope-replica-no-promote-tombstone`     | a promoted window serves before applying the tombstone      | `RevokedGone` fails                                                                    |
| `scope-overlap`                          | none                                                        | `OverlapExact` holds                                                                   |
| `scope-overlap-no-prune-byids`           | a prune skips a row another scope claims                    | `OverlapExact` fails: a deleted row survives both settles                              |
| `scope-overlap-no-delete-byids`          | a log delete removes directly                               | `OverlapExact` fails: a moved row is lost                                              |

The models found five rules that this document now states:

1. The host replicates the authoritative removal, also for a row it keeps under its own deferral (6.5).
2. A promoted window applies a persisted tombstone first (6.5).
3. A promoted window writes its store and its cursor to disk before it serves (6.5).
4. A reload sweeps deferrals that its own outbox does not protect, and replays its own unsent writes (6.3).
5. A host reload of a revoked scope publishes the revocation again (6.5).

Run: `JAVA_HOME=/opt/homebrew/opt/openjdk bun tests/models/run-models.ts`.

## 12. Coverage for each cell

"Model" names a model action, rule or configuration. "Trace" is a test in section 10. "Unit" is a test that the build pass writes next to the code.

| Cell                                                                                             | Coverage                                                                                                        |
| ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| 2.2 exact composition with late positions                                                        | Model `RefillExact` and 3 mutations; traces 2, 3                                                                |
| 2.2 retry of a settle from its own `from`                                                        | Model `RequestSettle` (pages of one action, `busy`); unit                                                       |
| 2.3 projection of actions and pending slots                                                      | Trace 5; unit for channel entities                                                                              |
| 2.3 lifecycle slots, co-owner removal                                                            | Unit: a `session_owners` delete between pages removes the conversation from the `user:` composition             |
| 2.4 byIds before the commit, failure retries                                                     | Model `ScopeOverlap` `ByIds`; unit for `BYIDS_FAILED`                                                           |
| 2.5 keyset cursor, ties, byte caps                                                               | Traces 3, 4; unit with equal `_creationTime` values                                                             |
| 2.6 page limits                                                                                  | Trace 4; unit for the 8 MiB and 1,000-scan limits                                                               |
| 3.1 stamping and indexes                                                                         | Trace 7 (today); unit: every write of the five tables carries `home_scope`                                      |
| 3.2 `user:` coverage                                                                             | Trace 6; unit including conversations and `session_owners`                                                      |
| 3.3 row shapes equal byIds                                                                       | Unit: for one row, snapshot row deep-equals the byIds row                                                       |
| 3.4 windows                                                                                      | Unit: conversations at the window edge; 501 messages                                                            |
| 4.1 channel access without `team_id`                                                             | Unit in `apps/server/convex/interest-scopes.access.test.ts`; the workspace access guard                         |
| 4.2, 4.3 channel actions and projection                                                          | Trace 8 (today); unit after the change                                                                          |
| 4.4 `chat.messagesByIds`, reaction replace                                                       | Unit                                                                                                            |
| 5.3 `HEAD` in every state, `latestHead`                                                          | Model `HeadPush`, `After`, configuration `scope-sync-no-latest-head`                                            |
| 5.3 `refilling`, `settling`, `backfilling` rows                                                  | Model `RequestPage`, `RequestSettle`, `RequestRange`, `Receive`                                                 |
| 5.3 stale replies                                                                                | Model `Fresh`; configurations `no-attempt-fence`, `no-epoch-fence`                                              |
| 5.3 breaker and half open                                                                        | Model `Failed`, `Cooldown`; configuration `no-breaker-cooldown`                                                 |
| 5.3 revocation, tombstone, restoration                                                           | Model `Revoke`, `Restore`, `Resubscribe`, `Purge`; `ScopeReplica` `Refuse`, `Resubscribe`                       |
| 5.3 `SCOPE_REMOVED`, `SCOPE_ADDED`, `LEGACY_TEAM_CURSOR_FOUND`, `MISSING_IN_SWEEP`, `HEADS(a=0)` | Unit on `transitionScopeState`                                                                                  |
| 5.3 `DEMOTED`, `PROMOTED`, `HYDRATED_FROM_DISK`                                                  | Model `HostChange` (`ScopeSync`), `Failover` and `Reload` (`ScopeReplica`)                                      |
| 5.3 `SIGN_OUT`                                                                                   | Model `SignOut`, `NoCrossAccount`                                                                               |
| 5.5 two hosts and the commit lock                                                                | Unit with two stores sharing one fake lock; not in the models                                                   |
| 6.1 page skips rows newer from another log                                                       | Unit                                                                                                            |
| 6.2 delete ledger and one transaction                                                            | Model `no-persist-prune`; mount test on Dexie and SQLite                                                        |
| 6.3 protections, deferrals, release and sweep                                                    | Model `deferred`, `Ack`, `Reload`; unit for each protection kind and each release hook                          |
| 6.4 overlapping scopes                                                                           | Model `ScopeOverlap` and 2 mutations                                                                            |
| 6.5 `scopeRemoval`, snapshot omit, promotion                                                     | Model `FollowerApply`, `Failover`; configurations `no-replicate-removal`, `no-promote-tombstone`; engine unit   |
| 6.6 detail marks                                                                                 | Model `DetailStep`; configurations `no-detail-probe`, `no-follower-pinned-purge`; mount test for read-only edit |
| 7 aligned heads within 96 bytes                                                                  | `bun apps/web/perf/sync-budgets.ts`; trace 9; unit for duplicates and refused scopes                            |
| 8 source guard                                                                                   | the guard test, with a fixture for each forbidden pattern                                                       |

## 13. Open questions

None blocks the build. Each has the recommendation that this document already applies.

1. **Should the solo window run scope machines at all?** Applied: yes, with the commit lock (5.5), so a hung host does not stall scope sync. The alternative, running scopes only on the elected host, is simpler but leaves every scope stale while a hung host holds the lock.
2. **Should a settle commit wait for byIds of every thin upsert?** Applied: yes (2.4). A refill is rare, and a commit with partial rows would show rows without fields.
3. **Should a second followed scope be added to `ScopeSync`?** Applied: no. `ScopeOverlap` covers the shared-row rules in isolation; a combined model passes the 120-second limit of the runner (an estimate from the round-3 runs, where adding windows to `ScopeSync` alone did).

## 14. Resolution of the round-2 review

| Review item                                                                                        | Resolution                                                                                                                                                                                         |
| -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| (a1) channel access without `team_id`; `hostsAnchorIn`, `runsAgentIn`                              | 4.1                                                                                                                                                                                                |
| (a2) `HEAD` dropped in `backfilling` and `settling`                                                | 5.1 `latestHead`, 5.3; model `scope-sync-no-latest-head`                                                                                                                                           |
| (a3) row enrichments                                                                               | 3.3                                                                                                                                                                                                |
| (a4) solo fallback, two hosts, demotion cleanup                                                    | 5.5, 5.3 `DEMOTED`                                                                                                                                                                                 |
| (a5) revoked to subscribing; census files and commit                                               | 5.3, models `Restore` and `Resubscribe`; 9                                                                                                                                                         |
| (b1) overlapping scopes, move-delete race                                                          | 6.4; `ScopeOverlap.tla`                                                                                                                                                                            |
| (b2) chat and `authorizedFor`                                                                      | 4.2                                                                                                                                                                                                |
| (b3) byte caps and `.paginate()`                                                                   | 2.5, 2.6; trace 4                                                                                                                                                                                  |
| (b4) settle holes: pending projection, lifecycle, co-owner, byIds, last page size, busy starvation | 2.1, 2.3, 2.4, 5.3 (retry from `page`), 5.4                                                                                                                                                        |
| (b5) backfill against the no-migrations rule                                                       | 3.1, 3.5                                                                                                                                                                                           |
| (b6) disk delete gate, `landedSnapshots`, one transaction                                          | 6.2                                                                                                                                                                                                |
| (b7) `scopeRemoval`, `removalDeferred`, rejection                                                  | 6.3, 6.5                                                                                                                                                                                           |
| (b8) chat write cost, hot rows, wake fan-out, `messagesByIds`, reaction removal                    | 4.3, 4.4                                                                                                                                                                                           |
| (b9) breaker half open, stale anchor                                                               | 5.3 `COOLDOWN_ELAPSED`                                                                                                                                                                             |
| (b10) positional `h[i]`                                                                            | 7                                                                                                                                                                                                  |
| (c1) `Evict` in the model                                                                          | `ScopeReplica` `Evict` replicates `rm` for every held row, defers dirty rows, clears only the host cursor                                                                                          |
| (c2) omniscient `CatchUp`                                                                          | `ScopeSync` `HeadPush`, `Behind`, `RequestRange`                                                                                                                                                   |
| (c3) single-page atomic settle                                                                     | `ScopeSync` `RequestSettle` pages                                                                                                                                                                  |
| (c4) no second scope; irreversible revoke                                                          | `ScopeOverlap`; `Restore`, `Resubscribe`                                                                                                                                                           |
| (c5) borderline configurations                                                                     | `no-detail-probe` and `no-follower-pinned-purge` replace the direct ones and need multi-step behaviors (a move, a failover); `no-breaker-cooldown` stays as the liveness check of the breaker exit |
| (c6) trace test scopes and pagination                                                              | 10                                                                                                                                                                                                 |
| (d1) `table` and `next`                                                                            | 2.1, 2.5                                                                                                                                                                                           |
| (d2) `scopeSettle` args, `pending`, lifecycle, floor check                                         | 2.1, 2.3                                                                                                                                                                                           |
| (d3) byte caps, partial rows                                                                       | 2.6, 2.4                                                                                                                                                                                           |
| (d4) reset                                                                                         | 3.5                                                                                                                                                                                                |
| (d5) conversation window                                                                           | 3.4                                                                                                                                                                                                |
| (d6) enrichments                                                                                   | 3.3                                                                                                                                                                                                |
| (d7) channel access, stamps, `messagesByIds`, reactions                                            | 4                                                                                                                                                                                                  |
| (d8) machine details                                                                               | 5.1, 5.3, 5.5                                                                                                                                                                                      |
| (d9) cross-scope freshness structure                                                               | 6.1                                                                                                                                                                                                |
| (d10) persistence                                                                                  | 6.2                                                                                                                                                                                                |
| (d11) `removalDeferred`, `scopeRemoval`, release hooks                                             | 6.3, 6.5                                                                                                                                                                                           |
| (d12) overlapping deletes                                                                          | 6.4                                                                                                                                                                                                |
| (d13) deleted or moved mark                                                                        | 6.6                                                                                                                                                                                                |
| (d14) heads order                                                                                  | 7                                                                                                                                                                                                  |
