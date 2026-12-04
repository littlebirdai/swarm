# Swarm's principles

How work on swarm is judged, beyond the shared principles in docs/principles.md (ids `PR-<area>-<n>`), which apply here as well and are not repeated. This file holds what is swarm's own: principles whose evidence comes almost entirely from swarm sessions, and the swarm form of a shared principle where swarm's steering names something concrete in this codebase. Each carries a stable id (`CC-<area>-<n>`) so a plan, a review or a card can cite it.

Swarm is a local-first product used all day by the people who build it, across web, desktop, mobile and the CLI, with many agent sessions working in one checkout at once. Most of what follows comes from those facts: a lag, a lost message or a flicker is felt immediately, and a mistake in shared infrastructure reaches every session and every client at once.

The evidence line gives the corrections and sessions the principle was asked for in, and names the section of CLAUDE.md where the team recorded the rule, when there is one. A shared principle a swarm form extends is named in brackets.

## Store and data

### CC-store-1 Every fact has one home, and the surface paints from the store

Server data a surface renders lives in the store, and the surface reads the store; a live query only feeds it. A populated cache is the ordinary first paint, so a skeleton is honest only for a genuinely cold cache. Each field, membership or count is written in exactly one place, and every other view derives it at read time through a selector, never through a second writable copy kept in step. Derived or joined fields from the server (an assignee's avatar, a plan's progress) are re-derived live from their raw fields rather than stored optimistically. A new synced collection is one registration that everything else derives from.

Why: copies drift the moment two feeders or two readers disagree about which one is current, and each drift then needs its own reconciler. A surface that waits on the network when the answer is already local feels slow in a product built to feel instant.

Evidence: 13 corrections across 13 sessions [PR-code-1]: swarm/6faa44cb, swarm/jx74z5d, swarm/c26c9845, swarm/jx75vha, vello/d4dab4d0, swarm/b795b31f, swarm/2f965f0d, swarm/ca8c862a, swarm/116ee3ec, swarm/62a49be8, swarm/7d29c234, swarm/733dcc00, swarm/f631eb0e. Recorded in CLAUDE.md (Store: Local-first is the law).

### CC-store-2 What a person does shows at once and is never lost

Every user action renders from the local store synchronously: the optimistic write happens in the action's draft and a side effect carries it to the server, and a create writes a stub row that the server's row supersedes. The store already provides this, so a feature adds no parallel optimistic state, timers or hand-written pending locks. What a person sends or starts (a message, an upload, a call they joined) keeps its true order, finishes in the background if still pending, and can never be lost, duplicated or silently dropped; model the state so those outcomes cannot be represented.

Why: losing or scrambling what a person did destroys trust faster than any other bug, and a second optimism layer beside the store's is where the losses came from.

Evidence: 15 corrections across 13 sessions: swarm/c7f5f0a6, swarm/949849b2, swarm/4a588d0d, swarm/6026b7e4, swarm/2907ac83, swarm/3d59bf6c, swarm/6d17a0fa, swarm/638ee419, swarm/jx7c3x7, swarm/be5f2068, swarm/d9511a43, swarm/0853ea59, swarm/ea723145. Recorded in CLAUDE.md (Store).

### CC-store-3 Workspace is access, team_id is routing

Two fields answer two questions and are never read for each other. `workspace` decides who may read a row; `team_id` decides whose inbox, feed and notifications it flows to and grants nothing. Personal is a positive value, an unresolved viewer matches nothing, and reads may default while writes name their workspace explicitly. Reads, visibility writes, enumeration and team switches go through the existing chokepoints, so the rule is enforced where every path passes.

Why: conflating the two leaked private rows into team views and made the personal workspace unreachable, a class of bug that one field per question removes.

Evidence [PR-code-1, PR-product-6]: 2 corrections across 1 session: swarm/219bd4c6; recorded in CLAUDE.md (Workspace access vs routing).

## Code

### CC-code-1 Self-healing systems, visible failure

When a result keeps needing manual intervention or a workaround, change the system so it produces that result on its own. The daemon, the browser bridge, sync and the other tools people depend on recover by themselves from conditions already known, and detect stuck states and report them. When something does fail, the UI says so plainly, stays up long enough to read, and puts the recovery action next to the message. Long operations show progress and end with a clear result. A flow that cannot finish without the user becomes a guided step in the product, not an instruction in the docs.

Why: manual one-offs, silent spinners and fragile daemons push ongoing work and support back onto the owner.

Evidence: 52 corrections across 45 sessions [PR-code-2]: swarm/446fdf0b, swarm/64995d35, swarm/9bb93b3f, swarm/fa0d609c, swarm/a13c6b2d, swarm/bc05fcae, swarm/906a0808, swarm/c760787a, swarm/1861a847, swarm/738de269, swarm/6d66a45e, swarm/0f33215d, swarm/204dc98c, swarm/c8c6771d, swarm/616fbff1, swarm/jx7162g, swarm/jx79098, swarm/jx7e9av, swarm/b7e8002b, swarm/jx73zke, swarm/c3f8856c, swarm/91cd1654, union-mobile-outreach/281e2ac7, bookmark/67e9d943, aurora/fc51b6ab, swarm/e6d9c003, swarm/0c1345c3, swarm/c35bef55, swarm/6fee4a65, swarm/ad386d76, swarm/ca17cd9c, swarm/a52e0a86, swarm/bb01e8f8, swarm/27e92264, swarm/d1c54572, swarm/8c983e64, swarm/262eb4b2, swarm/2de89e01, swarm/184842c5, swarm/ace992a7, swarm/90b055ca, swarm/75ad7b70, swarm/8c5048dc, swarm/c9d6048e, swarm/fb8238be.

### CC-code-2 Cut load at its source

Many sessions share one machine, so work that contends for it is shared or batched at its source rather than rationed. Typecheck through `swarm check`, which keeps one watcher per tree, never a fresh `tsc`; run the test files a change touches, and keep whole-suite runs rare. One window per origin syncs and the rest replicate. An always-mounted component subscribes to a signature of the fields it shows, not to a whole high-churn collection.

Why: a copy of the same work per session put the machine into swap and stalled everything on it, and gates that ration duplicated work keep the waste while adding a new way to fail.

Evidence: 3 corrections across 3 sessions: swarm/6d66a45e, swarm/1adfe699, swarm/1b910ce2. Recorded in CLAUDE.md (Typechecking; Store: One window syncs; Reading state in components).

## Shipping

### CC-ship-1 The backend ships before the client that calls it

Convex ships only when a person runs `apps/server/deploy.sh`, and web ships on every push, so a commit that adds a function and the code calling it deploys convex first, from a tree that contains origin/main, and pushes after. Never deploy from a tree behind origin/main, by any other route, because a deploy is a whole-tree snapshot that deletes what it lacks. A query that only enriches a surface tolerates a missing function, and code that reaches mobile works on binaries built before a native module it uses was added.

Why: every gap between the two clocks took a live surface down: deploys from stale trees deleted production functions three times in one day, and a client asking for a function prod lacked took out the whole conversation header.

Evidence [PR-product-4, PR-code-5]: 9 corrections across 8 sessions, 7 of them swarm: swarm/52d95fcf, swarm/81fa353e, swarm/19bfa707, swarm/e7b2cf97, swarm/1582c431, swarm/6faa44cb, swarm/71261eae. Recorded in CLAUDE.md (Convex deploys; Mobile bundle and native modules).

### CC-ship-2 Process weight matches the work

Work happens in the main checkout, with no branch, pull request or worktree unless someone asks for one, and a change is done when it is validated in the working tree. Agents decide how much ceremony a change needs: track only what benefits from tracking, extend an existing task instead of filing a duplicate, and when a gate or rule has no clear origin or purpose, find out why it exists and propose removing it rather than obeying it out of habit. Other sessions' uncommitted work in the tree is theirs: read it before editing a shared file and never revert it.

Why: mandatory overhead on every task and inherited gates slowed the owner's main-branch workflow and buried the board in noise.

Evidence: 11 corrections across 8 sessions: swarm/b8189b1a, swarm/e277f266, swarm/30f7f14e, swarm/af185144, swarm/26a56b6e, swarm/jx7b0e1, swarm/jx780bb, swarm/5ae87b50. Recorded in CLAUDE.md (Working directory; Git history).

### CC-ship-3 Finish the work instead of filing it

Work ends with what was asked done, not with a list of tasks for later. Do the follow-up that fits within the work you were given, and name the rest as suggested next steps in the reply, so the person decides what is worth pursuing. Bugs and follow-ups found along the way become tasks only when someone asks for them, and no prompt or snippet an agent writes tells other agents to end by filing what remains.

Why: a board filled with self-filed leftovers buries the work people actually chose, and an agent that files instead of finishing has handed its work back to the person it was meant to relieve.

Evidence [PR-process-2]: 2 corrections across 2 sessions: swarm/b3223646, swarm/23132c02. Recorded in the global agent instructions (Tasks & Plans: Finishing files nothing).

## Verification

### CC-verify-1 Carry over what already worked

Before changing or rebuilding something, list everything the current version does and does well, and carry all of it over. Test the paths and fallbacks that already work both before and after the change, such as the relay path behind a new direct one.

Why: redesigns silently dropped features the owner relied on, and a broken tool that used to work is a release blocker.

Evidence: 15 corrections across 12 sessions [PR-verify-2]: swarm/c26c9845, swarm/4b84ce1d, swarm/jx7evm9, swarm/91cd1654, swarm/a9c89211, swarm/0f83ee96, swarm/1ee27c51, swarm/378a9c20, swarm/fb8e21ef, swarm/c6f40e40, swarm/3f51d2f8, swarm/fa8d6b6a.

### CC-verify-2 A prompt change is proven on frozen moments

A change to a prod prompt is shown on real swarm moments before and after: freeze the moments that matter, take a baseline, change the prompt, and run `./evals check` until the verdict separates. A win needs `separated: better`; a handful of draws decides nothing, and gates fail on a single sample. Every headless model run, whether a dry run, a grade or a rehearsal, goes through `apps/cli/scripts/prompt-dry-run.ts`, the only harness that keeps the run out of the owner's inbox. Real content never enters git; only synthetic fixtures do.

Why: score-only comparisons on a few synthetic draws passed while real behavior regressed, and bare headless runs leaked into the founder's inbox on four separate days.

Evidence [PR-prompt-1]: swarm/fb8e21ef, swarm/jx7a1d6, swarm/jx79ea6. Recorded in CLAUDE.md (Prompt evals; Prompt dry runs).

### CC-verify-3 Done is observed where it lands

A green `swarm check` or a passing test shows that code runs, not that the feature works. Client behavior is checked in the owner's own Chrome through `swarm browser`, with screenshots in the thread; backend changes and anything that touches other sessions' work get an end-to-end run; something is deployed or attached only once it has been seen there. Scale the depth of checking to the risk: copy and small visual changes need a read and a typecheck, not a browser session.

Why: the owner caught done claims that rested on scores and typechecks while the real outcome was absent.

Evidence [PR-verify-2]: swarm/e2738e6f, swarm/790a2342.

## Design

### CC-design-1 Clear feedback, stable layout

Interactions never leave the user guessing or surprise them. Every action gets immediate, visible feedback. The layout holds still: opening, hovering, expanding or a status update never shifts content, moves the window or scrolls the reader. Primary actions are easy to find and look the same everywhere they appear. Overlays close in an obvious way. Selection and drop targets are impossible to miss, and controls keep strong contrast and generous hit areas. The app changes the visible conversation, surface or route only when the user asks, and standard OS keys work as expected. Walk through every state and transition before building.

Why: hidden actions, jumping layouts, silent states and unexpected view switches made features feel broken even when they worked.

Evidence: 47 corrections across 37 sessions: swarm/5cd65a63, swarm/8a5da82a, swarm/356f3371, swarm/2622f9a4, swarm/f388ef97, swarm/d78076a5, swarm/7603dece, swarm/bae26244, swarm/357dc99a, swarm/d0e1b2a5, swarm/d1b0172a, swarm/fcfb7767, swarm/6b76b81e, swarm/57e10167, swarm/3d3a114d, swarm/ba3755d7, swarm/23b202ab, swarm/26856fb1, swarm/377c6024, swarm/9924c5e6, swarm/03d88c38, swarm/2912b750, union-mobile/96cc4996, union-mobile-outreach/afd41522, swarm/904f00f7, swarm/81cae024, swarm/9e5d1eb5, swarm/665f4c2a, swarm/ca4d8feb, swarm/edddcb88, swarm/8d8ff33a, swarm/0cc88547, swarm/422f463a, swarm/f241b445, swarm/ff004dc3, swarm/3353b41a, swarm/6b3bfe46.

### CC-design-2 One scroller, content first

Each view has one scroll, the page's own: no scroll panes nested inside it and no frames inside frames, so containers grow to fit their content. Chrome earns its space: empty panels stay closed, secondary helpers fold away, rare actions get small controls, and on a narrow screen a side panel becomes a full-screen view with a way back.

Why: nested scrolls and permanent chrome fight the browser and waste the space the content needs.

Evidence: 22 corrections across 19 sessions: swarm/7e53831c, swarm/743fc3d3, swarm/72d440bf, swarm/e264cab9, swarm/619d3d49, swarm/52563eab, swarm/05bc9938, swarm/jx77j0w, swarm/jx73063, swarm/jx74ybv, swarm/db1f2407, swarm/1fe7e745, swarm/a5d9cd23, swarm/56a4bba2, swarm/23b202ab, swarm/db2088f5, swarm/f3a3d81e, swarm/d9e1ce6c, swarm/38109b53.

### CC-design-3 One design language on every platform

Swarm speaks one visual language: JetBrains Mono everywhere, mobile included through the Themed text components; colors from the `--sol-*` tokens, so a theme reaches every surface; keyboard keys rendered as `<KeyCap>` with the platform's modifier name, never as bare glyphs in the surrounding text. Color carries meaning, and everyday components get the same polish as the showcase surfaces. An object looks the same and opens the same page wherever it is referenced.

Why: too many font styles, weights and loud colors made surfaces read as uncohesive, and each surface that bypassed the shared fonts, tokens or components needed its own fix.

Evidence [PR-design-2, PR-design-4]: 29 of the 41 sessions behind PR-design-2 and 20 of the 26 behind PR-design-4 are swarm's, among them swarm/357dc99a, swarm/377c6024, swarm/c26c9845, swarm/be5f2068, swarm/58d03e78, swarm/9a39ebc7, swarm/0cc88547, swarm/2c03068a, swarm/04126458, swarm/1701d953. Recorded in CLAUDE.md (UI conventions).

### CC-design-4 Acting on an item takes you to it and keeps your way back

When a person acts on something from one surface (replies from a decision card, opens a notification, picks a search result, steps through a queue), the app opens that thing where it lives, selected and painted from the store at once, and keeps a plain way back to where they were. A step through many items stays beside the conversation it came from rather than dropping the person into a separate list with no return.

Why: an action that makes its item vanish, leaves the old selection in place or strands the person in another view reads as broken, and they stop trusting that acting from a card or alert lands anywhere useful.

Evidence [CC-design-1, CC-store-1]: 3 corrections across 3 sessions: swarm/55c400b3, swarm/7d29c234, swarm/76fe128d.

## Product

### CC-product-1 Defaults just work

Defaults make a feature work the first time and never lose what the user already gave it. Start from the choices and setup they already made (the last microphone and camera, the open repo and team), keep anything they typed as a draft until they throw it away, keep every client current without asking them to update, and do not assume one account per service. When something they pointed at no longer exists, say so and offer a way to recover.

Why: a feature that fails quietly or forgets the user's state looks broken, even when the code behind it is correct.

Evidence: 12 corrections across 11 sessions: swarm/5cd65a63, swarm/c64919c4, swarm/106d22b7, swarm/f8e404e4, swarm/c8c6771d, swarm/36878dea, -Users-ashot/b22e7a56, swarm/2ec12812, swarm/c91f47c0, swarm/ec16e62c, swarm/b3c70aa8.

### CC-product-2 A message reaches the people it is for, once, and gets noticed

Every message and notification goes to exactly the audience it was addressed to, in the channel the sender chose: a message to one person stays one to one unless the sender chose a group. It arrives once, carries its real author, and reads well on the surface that shows it. It gets the recipient's attention where they are, including when its thread is closed or they are on a call, and clicking it opens the thread. A badge or alert counts only what is waiting on that person, and it clears the moment they have seen it; runs they did not address to themselves, such as an agent's work or a recurring trigger, do not ring for them. A person can turn notifications off for any thread.

Why: a message that lands in the wrong room, arrives twice, names the wrong author or arrives silently makes people miss what matters, and then stop trusting the channel at all. An alert that never clears, or rings for work that was never theirs, teaches them to ignore every alert.

Evidence: 30 corrections across 26 sessions: swarm/0f1ec09f, swarm/10f5a1df, swarm/148dc33b, swarm/44076792, swarm/6079b35f, swarm/8644250c, swarm/3dd04819, swarm/6f46e420, swarm/f53fa6df, swarm/3bf087ae, swarm/2e154d8a, swarm/1a972efd, swarm/24470faa, swarm/f9fc999c, swarm/09594a71, swarm/63452593, swarm/bd06ec0e, swarm/57c83dab, swarm/c8381c08, swarm/9547fac0, swarm/eb4f2e4c, swarm/2e72a830, swarm/ae1cca4f, swarm/7da2df3f, swarm/657bcf6b, swarm/792a92da.

## Agents

### CC-agents-1 Inbox only for real asks

Keep the human's attention for what only they can do. Work an agent delegates or schedules (workers, reviewers, trigger runs, test runs) nests under the session that owns it, a body of work reaches the human as one head thread, and only an item that waits on their decision or action enters their inbox or decision stack. Wake an old or killed session only when it still owns work that must change, since a wake reloads its whole context, and report state honestly: dormant when waiting on an automatic wake, needs-input only when a person must act.

Why: every row in the needs-input queue costs attention, and inbox noise and needless wakes buried the few asks that mattered and wasted tokens.

Evidence: 42 corrections across 33 sessions: swarm/75340f90, swarm/eb7cdbed, swarm/ac950a1e, swarm/2622f9a4, swarm/b8189b1a, swarm/fb8e21ef, swarm/jx7csbd, swarm/jx76e8h, swarm/jx7bs90, swarm/jx7as3d, swarm/700edf11, swarm/jx7er8q, swarm/7064c786, swarm/c397f70d, swarm/ab9f99a3, swarm/jx72nyf, swarm/jx7ey9r, union-mobile/bb47b784, -Users-ashot-src/c71b7cc8, -Users-ashot-src/421e971d, union-mobile-outreach-backend/d98a708c, swarm/10c015f6, swarm/378a9c20, swarm/88b135ad, swarm/32ae8b13, swarm/0f3d4676, swarm/7bf7bf94, swarm/f596c8b0, swarm/e6536ab5, swarm/4a7919d2, swarm/abe1ff02, swarm/c97da9d2, swarm/66f03e62.

### CC-agents-2 A decision card carries its own context

Before a direction that is costly to undo (a schema, a protocol, a migration), trace how the whole loop would work and queue the choice with `swarm decide` rather than building on a guess. The card is the whole message: what the thing is, what the system does today, what each option costs, your recommendation and why, and exactly what you need, in plain words someone who never opened the session can act on. Check what the system already does before asking, and withdraw a card the work has moved past.

Why: cards with bare ids and buried asks could not be decided without opening the session, which defeats the queue, and directions nobody examined wasted the build.

Evidence [PR-agents-3]: swarm/894d8984, swarm/a5d62c59, swarm/30f7f14e, swarm/fb8e21ef, swarm/jx7fk24, swarm/7f143785, swarm/717f2b8e, swarm/378a9c20, swarm/45e09d37, swarm/aded396f, swarm/d4517ec3, swarm/84ba71e9, swarm/13a8a115, swarm/4ef5e6aa, swarm/cc3323ac.

### CC-agents-3 Strongest model decides, briefed in full

Give the work that decides quality, the hard judgment calls and the core build, to the strongest model available, and keep the orchestrator for coordination. Brief every worker in full: the quality bar and every constraint the human set, including tools or paths they ruled out. A worker only knows what its brief says, so anything left out is something it may redo or contradict.

Why: decisions made by a weaker model or an under-briefed worker cost rework.

Evidence: 6 corrections across 5 sessions: swarm/fb8e21ef, swarm/jx7csbd, swarm/6ed7379d, swarm/jx72xk0, aurora/fc51b6ab.

### CC-agents-4 Recurring work earns its cadence

Recurring agent work lives in triggers, never in a hidden loop, so a person can see when it runs, why, and change it. A standing duty runs as a fresh spawned session with a precheck that spends nothing when nothing changed. Each run judges whether it still earns its cadence and stops, slows down or folds into a sibling when it does not. Standing automations get pruned periodically and run on the cheapest model that does the job.

Why: hidden, stale or overlapping loops wasted capacity and attention; one cleanup found 51 triggers.

Evidence: 6 corrections across 6 sessions: swarm/d2892238, swarm/jx75tcn, swarm/jx7csbd, swarm/fb8e21ef, swarm/ffa3b13c, -Users-ashot-src/c71b7cc8.

### CC-agents-5 Agent runs spend quota before money

Agent sessions, evals, judges and trial runs use the owner's subscription logins by default, so they cost quota rather than money. A metered API key is for what a subscription cannot serve, and only billed spend counts as money: budgets, caps and cost reports keep dollars and quota apart, and a question about spending names the dollars that would actually be billed.

Why: runs routed to metered keys turned covered work into bills, and caps that added quota to dollars stopped runs that cost nothing and asked the owner to approve spend that need not exist.

Evidence: 4 corrections across 2 sessions: swarm/378a9c20, swarm/1f6146fa.

### CC-agents-6 The team's own roles and agents run open by default

Roles, leads and agent sessions start work, spend and admit runs freely unless a person turned a limit on. A cap, budget, approval gate or concurrency ceiling is an option a team can choose, shipped off for new and existing roles alike, and when one is on it states what it protects. Volume the owner asked for is limited only by what the machines can actually carry, never by a count of unanswered asks or a rule nobody chose.

Why: limits added by default stalled the work the owner had just asked for, and every one of them had to be found, explained and removed by hand before anything moved.

Evidence: 6 corrections across 5 sessions [PR-product-2]: swarm/193c74c3, swarm/be3269af, swarm/92d5aeac, swarm/fb8e21ef, swarm/378a9c20. Union holds the same rule for access as UN-process-4.

### CC-agents-7 Agents speak up and show their work

An agent with something a person in front of it needs says it without waiting to be asked: in a call, a thread or a lead's conversation, it offers what the code and the team's record show about what is being discussed, and when a page, chart or table would make the point faster than prose, it makes one and puts it inline. Holding back to save context or to avoid interrupting is the wrong default when someone is present and the content bears on their work. CC-agents-1 decides what enters a person's inbox; it is not a reason to stay quiet with someone already in the conversation.

Why: agents that stayed silent or described instead of showing left the people they were meant to help without the answer that was one message away.

Evidence: 3 corrections across 3 sessions: swarm/b986aae9, swarm/fb8e21ef, swarm/f3a3d81e. The same ask about huddle agents a week earlier is ct-70894.
