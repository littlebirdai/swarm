# Store slices for inboxStore

`packages/client-store/src/inbox-store.ts` composes domain slices under `packages/client-store/src/slices/`. Every slice keeps the store's public API and mutation pipeline unchanged.

## File layout and naming

- Place each new slice in `apps/web/store/slices/<domain>-slice.ts` using kebab-case file names.
- Keep each slice file under 800 lines.
- Add no code comments (`swarm/no-comments`). Explain design rules in architecture docs or clear symbol names.
- Use relative imports, never `@/`, and never `import.meta`. The mobile app bundles `packages/client-store/src/inbox-store.ts` with Metro, which resolves `@/` to the mobile root and rejects `import.meta`.
- Keep no top-level mutable bindings (`let`, `var`, `new Map`, `new Set`) in a slice so simulated windows stay isolated.

## Slice contract

Each slice module owns one domain's state keys, types, helpers, and mutators:

1. Export `<Domain>SliceState` with the domain's initial state fields and types.
2. Export `<Domain>SliceActions` with the domain's action and selector signatures.
3. Export `<Domain>Slice = <Domain>SliceState & <Domain>SliceActions`.
4. Export `create<Domain>Slice(set, get)` (or omit unused `set`/`get` parameters) returning the domain's initial state and functions.
5. Wrap every store mutation with `action()`, `asyncAction()`, `receiptAsyncAction()`, or `sync()` from `packages/client-store/src/mutative-middleware.ts`. Use raw `set()` only for ephemeral UI or media state that never persists or dispatches.
6. When the domain owns store-level `SyncOpts` entries, export `<DOMAIN>_SYNC_OPTS` and spread it into `STORE_SYNC_OPTS` in `packages/client-store/src/inbox-store.ts`. All incoming data still flows through `syncTable`, `syncRecord`, and `syncOverlay`.
7. When a `receiptAsyncAction()` needs a rejection rollback in `_handleReceiptRejection`, export a pure draft helper from the slice and call it from `_handleReceiptRejection`.
8. Never import a value from `packages/client-store/src/inbox-store.ts` from a slice (`import type` only). Define a narrow `<Domain>Draft` type for the draft fields the slice reads or writes.

## Composing into inboxStore

In `packages/client-store/src/inbox-store.ts`:

1. Import `create<Domain>Slice`, `<Domain>Slice`, and any `<DOMAIN>_SYNC_OPTS` or helpers.
2. Extend `InboxStoreState` with `<Domain>Slice`, and add `keyof <Domain>Slice` to the `Omit<RegisteredCollectionSlots, ...>` clause if the slice narrows any key from `packages/client-store/src/client-sync-registry.ts`.
3. Spread `...create<Domain>Slice(set)` (or `(set, get)`) inside `inboxStoreConfig`, keeping the `storeHmr` markers in `apps/web/plugins/storeHmr.ts` intact.
4. Do not add re-export shims for moved internal helpers. Update any caller or guard test to import from the slice directly.
5. Lower the line pin for `packages/client-store/src/inbox-store.ts` in `packages/ratchet/max-lines-baseline.txt` to the new line count, rounded up to the next multiple of 50. The max-lines guard pins in steps of 50 lines.

`packages/client-store/src/slices/calls-slice.ts` is the reference implementation of this pattern.

## Values that stay in inboxStore

Some per-window bindings must stay in `packages/client-store/src/inbox-store.ts`, because `apps/web/store/__tests__/sim/window-slots.ts` saves and restores them through the store's seam (`__inboxStoreWindowBindings`). Examples are `recentlyRequestedPendingMessages`, `resolvedSessionPreparations`, `retiredAckTs` and `deferredDeletedSessions`. The functions that read or write these bindings also stay in `inboxStore.ts`.

When a slice needs one of these functions or values:

1. Export a `<Domain>SliceDeps` type from the slice. Write each entry as an explicit function or value type. Do not use `typeof` on a value from `inboxStore.ts`.
2. Add a `deps: <Domain>SliceDeps` parameter to `create<Domain>Slice`, and pass the values from `inboxStoreConfig`.
3. When a pure helper of the slice needs a dependency, give the helper a parameter for it. A module-level helper cannot read `deps`.

`packages/client-store/src/sync-row-apply.ts` holds the applier for incoming rows (`createApplyIncomingSyncRows`). It is a factory, not a slice: `inboxStore.ts` creates the applier once with `SYNC_REGISTRY` and the post-create callbacks, and passes it to `createSyncIntakeSlice` and `createScopeReplayActions`.

## Session and sync slices

| Slice                         | What it owns                                                                                          |
| ----------------------------- | ----------------------------------------------------------------------------------------------------- |
| `session-triage-slice.ts`     | Stash, kill, close, delete, dismiss, restore, snooze, defer and rest, and the hide and close helpers. |
| `session-marks-slice.ts`      | Pin, adopt, rename, character, favorite, bookmark, privacy and share links.                           |
| `conversation-edits-slice.ts` | Project, agent and model changes, and generic conversation patches.                                   |
| `message-send-slice.ts`       | Send, retry, cancel, queue and release of messages, and gate answers and suggestions.                 |
| `session-commands-slice.ts`   | Hibernate, restart, rewind, backend switch and the generic conversation command.                      |
| `drafts-and-queue-slice.ts`   | Composer drafts and queued messages.                                                                  |
| `session-create-slice.ts`     | Session creation and optimistic session stubs.                                                        |
| `session-resolution-slice.ts` | Stub to server id resolution, stranded stub repair and post-create intents.                           |
| `session-seed-slice.ts`       | Injected and seeded session rows and fork stubs.                                                      |
| `navigation-slice.ts`         | The current session pointer, keyboard navigation and view records.                                    |
| `inbox-view-filters-slice.ts` | Project and label filters, inbox view modes, manual order and recent visits.                          |
| `palette-and-follow-slice.ts` | The palette, follow mode, create modals and current conversation settings.                            |
| `triggers-and-mods-slice.ts`  | Trigger edits, saved views, mod objects and a small set of single-field writes.                       |
| `replication-slice.ts`        | The liveness overlay, replicated fields and the inbox id sets.                                        |
| `sync-acks-slice.ts`          | Sync acknowledgements and field lock release.                                                         |
| `gesture-bridge-slice.ts`     | Gestures that sibling windows broadcast.                                                              |
| `sync-intake-slice.ts`        | `syncTable`, `syncRecord`, `syncOverlay`, sync metadata and feed pages.                               |
| `sync-cleanup-slice.ts`       | Revoked, deleted and ghost rows, team feed purges and cargo patches.                                  |

The derived inbox code (membership, placement, visual order, wake signatures and row helpers) is not a slice. It is in `packages/client-store/src/inbox/`, in the layers that `docs/architecture/inbox-store-layers.md` describes.
