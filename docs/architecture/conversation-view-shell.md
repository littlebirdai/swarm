# Shell pattern for ConversationView

`apps/web/components/conversation-view.tsx` is a layout shell. It mounts one feature component per file under `apps/web/components/conversation/` and wires shared state between them.

## File layout and naming

- Place each feature in `apps/web/components/conversation/<feature>.tsx` using kebab-case file names.
- Keep each feature file under 800 lines.
- Add no code comments and no lint disables (`oxlint-disable`, `eslint-disable`). Explain design rules in architecture docs or clear symbol names.
- Use relative imports, never `@/`, in any file that the mobile bundle can reach (`apps/mobile/lib/bundleGraph.guard.test.ts`).

## Feature contract

Each feature module owns one surface or interaction. `ConversationComposerDock` reads the session skills, file paths and mention items itself (`useSessionMentions`).

The contract:

1. Export one component with an explicit props interface. Pass the exact data and callbacks the feature reads; avoid passing the whole view state object.
2. Keep render inputs, store reads, and behavior unchanged when moving code out of `apps/web/components/conversation-view.tsx`.
3. Do not add new store subscriptions on per-keystroke or high-churn paths. Preserve each moved hook's wake signatures (`packages/client-store/src/wake-sig.ts`).
4. Keep React Compiler status unchanged. Because `apps/web/plugins/reactCompiler.ts` compiles `components/conversation/`, run `cd apps/web && bun ./scripts/react-compiler-report.ts <file>` on every new file (running `apps/web/scripts/react-compiler-report.ts` from the repo root misses the Babel plugin). Every moved component must compile with no flagged render-time reads or opt out with `"use no memo"` and state the reason here, because code comments are forbidden.

## React Compiler opt-outs

- `apps/web/components/conversation/session-overflow-menu.tsx` (`SessionOverflowMenu`) uses `"use no memo"` because `convLink` reads mutable share-token state during render. Compiling it would freeze share-scoped links.
- `apps/web/components/conversation/conversation-header.tsx` (`ConversationHeader`) uses `"use no memo"` because `convLink` reads mutable share-token state and `withShortcut` reads shortcut bindings during render. Compiling it would freeze share-scoped links and shortcut tooltips.
- `apps/web/components/conversation/transcript-virtual-rows.tsx` (`TranscriptVirtualRows`) uses `"use no memo"` because the virtualizer object is mutable: its virtual items, its `measureElement` callback and the new-row set change without a change of identity. The row also calls `formatRelativeTime`, which reads the clock. Compiling it would freeze the visible rows and the idle time stamp.
- `apps/web/components/conversation/use-transcript-virtualizer.ts` (`useTranscriptRowSizing`, `useTranscriptVirtualizerWiring`) uses `"use no memo"` because the hooks read the module height cache, the mutable virtualizer and ref values that other code writes. Compiling them would cache row sizes and scroll callbacks against stale values.
- `apps/web/components/conversation/use-transcript-scroll-controller.ts` (`useTranscriptScrollController`) uses `"use no memo"` because it reads `virtualizer.getTotalSize()` during render. The virtualizer keeps its identity when the size changes, so a compiled hook would freeze the total size and stop the progress and fill effects.
- `apps/web/components/conversation/conversation-feed.tsx` (`ConversationFeed`) uses `"use no memo"` because it calls `convLink` during render for the parent link and the continuation links. `convLink` reads mutable share-token state. Compiling it would freeze share-scoped links.
- `apps/web/components/conversation/use-conversation-view-prefs.ts` (`useConversationViewPrefs`) uses `"use no memo"` because the reset on a conversation switch calls `defaultDensity`, which reads the Simple view preference from the store during render. Compiling it would cache the default density against a stale preference.

## Conversation switch resets

The view stays mounted across session switches. The reset is keyed on `session_id`, not `_id`, because an optimistic fork or create changes its row id from a stub id to the real Convex id about one second after creation. A reset on `_id` would clear the scroll position and the density at that time.

- The shell resets its own refs and scroll state during render, because these are render-time ref writes.
- Each extracted hook that owns state resets that state itself: it keeps the last `stableConvKey` in state and compares it during render (`useConversationViewPrefs`, `useShareSelection`, `useStickyPromptState`).

## State that stays in the shell

- The `useVirtualizer` options: rows are placed with `top` (`directDomUpdatesMode: "position"`), not with a 3D transform, because a compositor layer for each row made each keystroke expensive. `anchorTo: "end"` and `followOnAppend: "auto"` apply only while `shouldFollowStreaming(userScrolled, guestStayAtTop)` is true, so a reader who left the tail is not pulled back down.
- `guestStayAtTop`: a share-link visitor that opens at the top stays at the top until they jump to the end.
- The pagination refs: `loadOlderArmedRef` and `loadNewerArmedRef` are set only by a real wheel or touch scroll, so a re-measure after a page loads cannot load the next page. `paginationCooldownRef` holds a deadline, not a flag, so it cannot stay set.
- `lastLiveAtRef`: the last time the session was seen producing output, so a mid-turn session with an old loaded tail is not labeled with an old time.
- The branch anchor layout effect, with its existing `eslint-disable-next-line react-hooks/exhaustive-deps` line. The React Compiler lint rules skip a function that suppresses a hooks rule. Without that line, the `useVirtualizer` call in the shell reports `react/incompatible-library`, which the lint baseline cannot accept for an existing file. The shell is not in `REACT_COMPILER_SOURCES`, so the compiler does not change it. Do not add other suppressions.
- The `memo(forwardRef(...))` export: the parents render several times for each session switch. Never call the inner render function as a plain function (`apps/web/lib/__tests__/fastRefreshBoundaries.guard.test.ts`).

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

| Module                                                                  | What it owns                                                                                                              |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `apps/web/components/conversation/conversation-providers.tsx`           | The context providers around the conversation.                                                                            |
| `apps/web/components/conversation/conversation-feed-parts.tsx`          | The drop overlay, the jump notice, the empty feed, the feed preamble, the story and summary feeds, and the feed tail.     |
| `apps/web/components/conversation/transcript-virtual-rows.tsx`          | The virtual rows of the transcript and the rules between them.                                                            |
| `apps/web/lib/timeline-rows/timeline-row.tsx`                           | The row dispatcher for commits, pull requests, events and system rows.                                                    |
| `apps/web/lib/timeline-rows/timeline-user-row.tsx`                      | The rows for user messages.                                                                                               |
| `apps/web/lib/timeline-rows/timeline-assistant-row.tsx`                 | The rows for assistant messages.                                                                                          |
| `apps/web/components/conversation/timeline-row-context.ts`              | The row context type, the row caches and the timeline walk helpers.                                                       |
| `apps/web/components/conversation/timeline-row-size.ts`                 | The estimated height of each row.                                                                                         |
| `apps/web/components/conversation/use-timeline-row-facts.ts`            | The hosted retry fold, the fork tip and the feature offer.                                                                |
| `apps/web/components/conversation/use-transcript-virtualizer.ts`        | Row keys, row sizes, measurement, the size drift correction and receipt toggles.                                          |
| `apps/web/components/conversation/use-transcript-scroll-controller.ts`  | Scroll position, pagination, the first landing and jumps to the start or the end.                                         |
| `apps/web/components/conversation/use-sticky-prompt-tracker.ts`         | The sticky prompt and the navigator position.                                                                             |
| `apps/web/components/conversation/use-conversation-search.ts`           | Local search state and the search over all pages.                                                                         |
| `apps/web/components/conversation/use-conversation-palette-commands.ts` | The command palette entries of the conversation.                                                                          |
| `apps/web/components/conversation/use-conversation-session-actions.ts`  | Copy all messages, copy a resume command and the profile pin.                                                             |
| `apps/web/components/conversation/conversation-feed.tsx`                | The scroll container, the empty feed, the story feed, the virtual rows and the feed tail.                                 |
| `apps/web/components/conversation/conversation-feed-lead.tsx`           | The git diff panel, the pinned lead and the thread suggestions above the feed.                                            |
| `apps/web/components/conversation/use-conversation-messages.ts`         | The visible messages and the facts derived from them (authors, thinking, tool change ranges, usage).                      |
| `apps/web/components/conversation/use-conversation-timeline.ts`         | Linked commits, pull requests and events, pending messages, the composite timeline, the "New" rule and the handoff rules. |
| `apps/web/components/conversation/use-conversation-permissions.ts`      | Team proposals, pending permissions and pending decisions.                                                                |
| `apps/web/components/conversation/use-hosted-approval.ts`               | The hosted approval state and the working phrase.                                                                         |
| `apps/web/lib/conversation/hosted-tail-card.tsx`                        | The approval card or status line at the end of the transcript.                                                            |
| `apps/web/components/conversation/use-session-lifecycle.ts`             | The liveness clock, the starting and ready states and the restart action.                                                 |
| `apps/web/components/conversation/use-fork-branches.ts`                 | Fork chips, branch preloads and the scroll-stable branch switch.                                                          |
| `apps/web/components/conversation/use-fork-navigation.ts`               | Message selection for a fork, the branch map and the rewind.                                                              |
| `apps/web/components/conversation/use-conversation-shortcuts.ts`        | The pane shortcuts, the effort keys, the Shift+Tab mode cycle and the copy link action.                                   |
| `apps/web/components/conversation/use-conversation-chrome.ts`           | The header height, the desktop drag region, the composer band, the sticky card height and the hidden pane scroll freeze.  |
| `apps/web/components/conversation/use-search-hit-activation.ts`         | The motion that brings a search hit into view and keeps the active hit marked.                                            |
| `apps/web/components/conversation/use-transcript-jumps.ts`              | Jumps to a message, the URL hash, the jump target, the branch anchor and the edge buttons.                                |
| `apps/web/components/conversation/use-review-composer.ts`               | The review bridge between the transcript and the composer.                                                                |
| `apps/web/components/conversation/use-conversation-view-prefs.ts`       | Density, expanded groups, the diff and thinking toggles and the view preferences.                                         |
| `apps/web/components/conversation/use-new-item-ids.ts`                  | The rows that animate in when they arrive.                                                                                |
| `apps/web/components/conversation/use-share-selection.ts`               | The message selection for a share link.                                                                                   |
| `apps/web/components/conversation/use-sticky-prompt-state.ts`           | The sticky prompt state, the navigator position and their toggles.                                                        |
| `apps/web/components/conversation/use-conversation-send-handlers.ts`    | Inline sends, Escape, the send-and-stash fallback, the Ask panel and the send to a role.                                  |
| `apps/web/components/conversation/use-known-pull-request-ids.ts`        | The pull request ids that the transcript links, stable while the members do not change.                                   |
| `apps/web/components/conversation/use-reveal-band.ts`                   | The reveal band state and its composer.                                                                                   |
| `apps/web/components/conversation/use-conversation-commands.ts`         | The tmux attach copy, the session copy and pin actions, the cloud agent actions and the command palette entries.          |
