# Shell pattern for ConversationView

`apps/web/components/conversation-view.tsx` is a layout shell. It mounts one feature component per file under `apps/web/components/conversation/` and wires shared state between them.

## File layout and naming

- Place each feature in `apps/web/components/conversation/<feature>.tsx` using kebab-case file names.
- Keep each feature file under 800 lines.
- Add no code comments and no lint disables (`oxlint-disable`, `eslint-disable`). Explain design rules in architecture docs or clear symbol names.
- Use relative imports, never `@/`, in any file that the mobile bundle can reach (`apps/mobile/lib/bundleGraph.guard.test.ts`).

## Feature contract

Each feature module owns one surface or interaction:

1. Export one component with an explicit props interface. Pass the exact data and callbacks the feature reads; avoid passing the whole view state object.
2. Keep render inputs, store reads, and behavior unchanged when moving code out of `apps/web/components/conversation-view.tsx`.
3. Do not add new store subscriptions on per-keystroke or high-churn paths. Preserve each moved hook's wake signatures (`apps/web/store/wakeSig.ts`).
4. Keep React Compiler status unchanged. Because `apps/web/plugins/reactCompiler.ts` compiles `components/conversation/`, run `cd apps/web && bun ./scripts/react-compiler-report.ts <file>` on every new file (running `apps/web/scripts/react-compiler-report.ts` from the repo root misses the Babel plugin). Every moved component must compile with no flagged render-time reads or opt out with `"use no memo"` and state the reason here, because code comments are forbidden.

## React Compiler opt-outs

- `apps/web/components/conversation/session-overflow-menu.tsx` (`SessionOverflowMenu`) uses `"use no memo"` because `convLink` reads mutable share-token state during render. Compiling it would freeze share-scoped links.
- `apps/web/components/conversation/conversation-header.tsx` (`ConversationHeader`) uses `"use no memo"` because `convLink` reads mutable share-token state and `withShortcut` reads shortcut bindings during render. Compiling it would freeze share-scoped links and shortcut tooltips.
- `apps/web/components/conversation/transcript-virtual-rows.tsx` (`TranscriptVirtualRows`) uses `"use no memo"` because the virtualizer object is mutable: its virtual items, its `measureElement` callback and the new-row set change without a change of identity. The row also calls `formatRelativeTime`, which reads the clock. Compiling it would freeze the visible rows and the idle time stamp.
- `apps/web/components/conversation/use-transcript-virtualizer.ts` (`useTranscriptRowSizing`, `useTranscriptVirtualizerWiring`) uses `"use no memo"` because the hooks read the module height cache, the mutable virtualizer and ref values that other code writes. Compiling them would cache row sizes and scroll callbacks against stale values.
- `apps/web/components/conversation/use-transcript-scroll-controller.ts` (`useTranscriptScrollController`) uses `"use no memo"` because it reads `virtualizer.getTotalSize()` during render. The virtualizer keeps its identity when the size changes, so a compiled hook would freeze the total size and stop the progress and fill effects.

## Moving a feature out of the shell

1. Move one self-contained feature at a time.
2. Do not leave re-export shims in `apps/web/components/conversation-view.tsx`. Update every caller and guard test in the same PR.
3. Lower the line pin for `apps/web/components/conversation-view.tsx` in `packages/ratchet/max-lines-baseline.txt` to the new line count, rounded up to the next multiple of 50.
4. Run `bun run lint:prune` when moved code changes lint baseline counts.

## Render-time ref writes stay in the shell

The React lint rules check hooks and components under `apps/web/components/conversation/`. They do not accept a ref write or a ref read during render. Keep these few render-time statements in `apps/web/components/conversation-view.tsx`, and pass the refs or the values to the feature module:

- `scrollToBottomFnRef.current`, `scrollToEdgeRef.current` and `rowLookupRef.current` assignments.
- The `useVirtualizer` call, `attributeMeasurementsByKey`, the scroll hold set-up and `adjustScrollForResizeRule`.
- `newItemIdsRef.current`, which the shell reads and gives to `TranscriptVirtualRows` as a value.

When a moved effect gets a ref or a stable setter as a hook input, add it to the dependency list. Its identity does not change, so the effect runs at the same times as before.

## Timeline rows

`renderTimelineRow` (`apps/web/lib/timeline-rows/timeline-row.tsx`) is a plain function, not a component. The row renderers live in `apps/web/lib/timeline-rows/` because a module under `apps/web/components/` may export only components (`apps/web/lib/__tests__/fastRefreshBoundaries.guard.test.ts`). The shell uses its return value to find the first row that draws something, for the "New" rule. It reads one `TimelineRowContext` object (`apps/web/components/conversation/timeline-row-context.ts`) that the shell builds on each render. The per-row caches are `WeakMap`s that the shell keeps in state, so a row keeps the same props when its inputs do not change.

## Modules that follow this pattern

`apps/web/components/conversation/conversation-header.tsx`, `apps/web/components/conversation/conversation-header-search.tsx`, `apps/web/components/conversation/conversation-composer-dock.tsx`, `apps/web/components/conversation/conversation-permission-dock.tsx`, `apps/web/components/conversation/conversation-sticky-prompt.tsx`, `apps/web/components/conversation/conversation-scroll-tools.tsx`, `apps/web/components/conversation/conversation-share-bar.tsx`, and `apps/web/components/conversation/session-overflow-menu.tsx` follow this pattern.

These modules also follow it:

| Module                                                                  | What it owns                                                                                                          |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `apps/web/components/conversation/conversation-providers.tsx`           | The context providers around the conversation.                                                                        |
| `apps/web/components/conversation/conversation-feed-parts.tsx`          | The drop overlay, the jump notice, the empty feed, the feed preamble, the story and summary feeds, and the feed tail. |
| `apps/web/components/conversation/transcript-virtual-rows.tsx`          | The virtual rows of the transcript and the rules between them.                                                        |
| `apps/web/lib/timeline-rows/timeline-row.tsx`                           | The row dispatcher for commits, pull requests, events and system rows.                                                |
| `apps/web/lib/timeline-rows/timeline-user-row.tsx`                      | The rows for user messages.                                                                                           |
| `apps/web/lib/timeline-rows/timeline-assistant-row.tsx`                 | The rows for assistant messages.                                                                                      |
| `apps/web/components/conversation/timeline-row-context.ts`              | The row context type, the row caches and the timeline walk helpers.                                                   |
| `apps/web/components/conversation/timeline-row-size.ts`                 | The estimated height of each row.                                                                                     |
| `apps/web/components/conversation/use-timeline-row-facts.ts`            | The hosted retry fold, the fork tip and the feature offer.                                                            |
| `apps/web/components/conversation/use-transcript-virtualizer.ts`        | Row keys, row sizes, measurement, the size drift correction and receipt toggles.                                      |
| `apps/web/components/conversation/use-transcript-scroll-controller.ts`  | Scroll position, pagination, the first landing and jumps to the start or the end.                                     |
| `apps/web/components/conversation/use-sticky-prompt-tracker.ts`         | The sticky prompt and the navigator position.                                                                         |
| `apps/web/components/conversation/use-conversation-search.ts`           | Local search state and the search over all pages.                                                                     |
| `apps/web/components/conversation/use-conversation-palette-commands.ts` | The command palette entries of the conversation.                                                                      |
| `apps/web/components/conversation/use-conversation-session-actions.ts`  | Copy all messages, copy a resume command and the profile pin.                                                         |
