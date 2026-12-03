# @codecast/persistence

This package holds the Codecast cache rules that do not depend on a platform.
Web uses it now. Mobile will use it when the phone app moves to SQLite.

The generic SQLite parts are in `@platform/engine/sqlite`: the `SqliteDriver`
interface, JSON encoding, the `PRAGMA user_version` schema open, and the
transaction helper that runs callbacks after a commit.

## Contents

- `sqlite/schema.ts`: the Codecast cache tables and their schema version.
- `sqlite/collections.ts`: collection rows and meta values. The caller gives
  the collection keys, the meta keys, the row validators and hydrators, the
  retention per collection, and the detail pins as `CollectionRules`.
- `sqlite/messages.ts`: the transcript tail and the navigator list of each
  conversation, with their retention.
- `sqlite/doc-detail-archives.ts`, `sqlite/cursor-backing.ts`: rules for doc
  archives in the outbox and for the account key of a cache epoch.
- `cache-retention.ts`: the retention for sessions, doc details and detail
  collections, and the transcript tail size.
- `collection-diff.ts`: the rules that let a delete reach the disk. The
  snapshot ledger is module state. One window holds one copy.
- `pending-message-journal.ts`: the journal of unsent messages.
- `outbox-row.ts`, `outbox-action-rows.ts`: the outbox row format and the rows
  each action writes.

## What stays in the web app

The web app keeps the parts that use browser APIs or the web sync registry:
the IndexedDB journal, the OPFS worker, epoch rotation, Web Locks, the
BroadcastChannel transport, the scope commit, and the composition in
`apps/web/store/persistence/sqlite/cache-storage.ts`.
The web app gives the registry to this package through `webCollectionRules` in
`apps/web/store/persistence/sqlite/collections.ts`.

## Tests

`bun test packages/persistence` runs the tables, collections, messages,
retention and outbox rules against `bun:sqlite`.
