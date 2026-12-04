# Inbox store layers

`packages/client-store/src/inbox-store.ts` holds the inbox store: its state shape, its actions and the code that boots and persists it. The inbox code that reads and derives from that state is in `packages/client-store/src/inbox/`. That code is in three layers. Each layer imports only from the layers below it.

| Layer   | Folder               | What it holds                                                                                                                 | It can import        |
| ------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| Store   | `store/slices/`      | Domain action slices composed into `inboxStore.ts`.                                                                           | View, state, utility |
| View    | `store/inbox/view/`  | The projections that the inbox panel draws: membership, placement, sections, visual order, grouping, chips and favorites.     | State, utility       |
| State   | `store/inbox/state/` | Draft writes, read marks, held overlay facts, pending sends, id rekeys and the wake signatures that gate store subscriptions. | Utility              |
| Utility | `store/inbox/utils/` | Pure functions of one row or one value: classification, ranking, row adapters, project paths and manual order arithmetic.     | Nothing above it     |

A module in a lower layer never imports a module in a higher layer. View modules do not import `store/slices/` action slices, so action slices can read view selectors without cycles. A type that a lower layer or slice needs from `inboxStore.ts` (for example `InboxSession`) comes in as `import type`. No module in `store/inbox/` or `store/slices/` imports a value from `inboxStore.ts`.

## View layer

The view layer turns the store state into what the inbox panel shows. Every function in it is a memoized selector. It runs on every inbox render, so it is the hot path for a large inbox.

- `inbox-membership.ts`: the working set (which sessions are in the inbox), the fold and the scope filter (mine or team).
- `inbox-visible.ts`: the visible set for one scope and focused session.
- `placement-model.ts`: the placement types, the section model, the asking and deadline signatures and the memo of placed results.
- `place-inbox-rows.ts`: `placeInboxRows`, which places every visible row in a section.
- `inbox-nesting.ts`: the rules that put a worker or a subagent under its parent.
- `inbox-visual-order.ts`: the order of the rows in the panel and the flat views.
- `inbox-chips.ts`, `inbox-grouping.ts`, `inbox-favorites.ts`: chip filters and counts, group views and the favorites shelf.

## State layer

The state layer writes to the store draft or keeps per-window state that the store reads.

- `wake-signatures.ts`: the signatures that a component subscribes to instead of a whole collection (`sessionsWakeSig`, `pendingSendWakeSig` and others). A heartbeat changes a row reference but not its signature, so a subscriber does not render again. See `store/wakeSig.ts`.
- `session-reads.ts`: read marks and the unread map.
- `held-overlay-facts.ts`: overlay facts held for a row that has not arrived yet.
- `pending-send.ts`, `session-rekey.ts`, `conversation-row-writes.ts`, `bucket-lookup.ts`: draft writes and lookups for the store actions.
- `store/slices/buckets-and-reads-slice.ts`: the state and actions for labels (buckets), label assignments and read marks. It follows `docs/architecture/inbox-store-slices.md`.

## Utility layer

The utility layer holds pure functions. A function in this layer reads one row or one value and returns a result. It can cache a result per row in a `WeakMap`.

- `session-classify.ts`: the work state, the bucket and the badges of one session.
- `session-rank.ts`: the sort rank and the comparators.
- `row-adapters.ts`: the adapters from an inbox row to the shared working-set and projection rows.
- `project-paths.ts`, `manual-ordering.ts`: project path rules and the arithmetic of manual order and filter terms.
- `viewer-id.ts`: the signed-in user's id (`myUserId`) and the id that the gesture bridge stamps (`bridgeUserId`).

## Per-window caches

Each browser window keeps its own placement caches. All caches are bounded: a memo keyed by scope keeps at most `PLACED_MEMO_CAP` (8) entries, and a per-row cache is a `WeakMap` that drops an entry when the store drops the row.

The multiplayer sim runs several windows in one process. So each module that keeps a cache in a module-level binding exports a `{ get, set, fresh }` seam, and `apps/web/store/__tests__/sim/window-slots.ts` lists the seam and classifies each binding. These modules are `held-overlay-facts.ts`, `wake-signatures.ts`, `inbox-membership.ts`, `inbox-visible.ts` and `placement-model.ts`. When you add a module-level `let`, `Map` or `Set` to `store/inbox/`, add it to the seam of its module and to `window-slots.ts`.

## Rules for new code

1. Put a new inbox function in the lowest layer that can hold it. A function that reads one row is a utility. A function that writes the draft or gates a subscription is state. A function that builds what the panel draws is view.
2. Use relative imports. Do not use `@/` or `import.meta`. The mobile app bundles these modules with Metro.
3. Import each function from the module that declares it. `inboxStore.ts` does not re-export these modules.
4. Keep each module under 800 lines.
