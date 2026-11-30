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

## Moving a feature out of the shell

1. Move one self-contained feature at a time.
2. Do not leave re-export shims in `apps/web/components/conversation-view.tsx`. Update every caller and guard test in the same PR.
3. Lower the line pin for `apps/web/components/conversation-view.tsx` in `packages/ratchet/max-lines-baseline.txt` to the new line count, rounded up to the next multiple of 50.
4. Run `bun run lint:prune` when moved code changes lint baseline counts.

`apps/web/components/conversation/conversation-header.tsx`, `apps/web/components/conversation/conversation-header-search.tsx`, `apps/web/components/conversation/conversation-composer-dock.tsx`, `apps/web/components/conversation/conversation-permission-dock.tsx`, `apps/web/components/conversation/conversation-sticky-prompt.tsx`, `apps/web/components/conversation/conversation-scroll-tools.tsx`, `apps/web/components/conversation/conversation-share-bar.tsx`, `apps/web/components/conversation/session-overflow-menu.tsx`, and `apps/web/components/conversation/late-join-summary-panel.tsx` follow this pattern.
