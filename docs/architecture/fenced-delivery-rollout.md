# Roll out fenced delivery

The target is one inbox per runnable session. The server assigns the delivery ID and
sequence, the current runtime claims a permit before acting, and settlement
records what happened. A send from another session queues by default. The
recipient's owner can grant steer to one sending session. A grant applies only
to that sender and a verified open turn. See [Edge events](edge-events.md).

## Paths to migrate

- **Daemon inbox.** `getPendingMessagesForDaemon` feeds the subscription,
  fallback poll and launch-prompt lookup. `claimPendingMessageForDelivery` grants
  the legacy claim. The daemon sends into a live pane, protocol bridge or
  Codex app-server thread. It can also repair and resume a transcript, carry
  input into launch, or start a fresh runtime on first delivery.
  See `apps/server/convex/pendingMessages.ts` and `apps/cli/src/daemon.ts`.
- **Launch and resume.** Composer and quick starts, task and role spawns,
  cloud placement, fork copies and imports can leave sessions on the legacy
  rail. Device commands start or resume the runtime. See
  `apps/server/convex/dispatch.ts`, `apps/server/convex/devices.ts`,
  `apps/server/convex/cloud.ts`, `apps/server/convex/forkCopy.ts`
  and `apps/server/convex/sessionRestart.ts`.
- **Hosted assistant.** The hosted turn engine reads pending input and decision
  answers and consumes them in its own turn transactions. See
  `apps/server/convex/assistant/input.ts` and
  `apps/server/convex/assistant/turns.ts`.
- **Queue producers.** Person and joint sends, session-to-session and role
  sends, trigger firings, task and decision notices, replies and recovery
  messages converge on `enqueuePendingMessage`. Explicit queue, deferred and
  held rows can still take the legacy branch on a fenced session. Some
  record-only notes intentionally wake no runtime. See
  `apps/server/convex/pendingMessages.ts` and `apps/server/convex/dispatch.ts`.
- **Prompt responses.** Legacy responses can travel as inbox messages or
  through `sendKeysToSession`. The fenced prompt-answer route already has its
  own epoch-bound claim and settlement. See
  `apps/server/convex/sessionRestart.ts`, `apps/cli/src/codex-prompt-cards.ts`
  and `apps/server/convex/lib/edge/prompt-answers.route.ts`.
- **Queue state and settlement.** Legacy paths release, reorder, merge, retry,
  reset and cancel rows. Daemon status writes and transcript echoes can settle
  legacy input. The stuck-message sweep retries, revives or expires it. Account
  moves relink the queue, and role code checks whether a legacy message is
  unsettled. See `apps/server/convex/pendingMessages.ts`,
  `apps/server/convex/messages.ts` and `apps/server/convex/orgRoles.ts`.

## Owned runtimes

An owned runtime is a pair of an agent and a transport that the daemon drives
through the provider adapter. Codex uses `app-server`. Claude Code uses `sdk`.
`OWNED_RUNTIMES` in `packages/agent-clients/src/executionBinding.ts` holds each
pair and its checkpoint handle prefix. The daemon boot registers the set of
agents that it owns (`owned_agents`). The server enrolls a fresh local launch
of an agent only when the registered boot owns that agent. A person who chose
Terminal for Claude sessions keeps the tmux start for Claude. The same set
controls the boot check when a start is claimed, the owned inbox in the work
feed, and a device move destination. A ready binding with the steer baton must
have the transport and the handle prefix of its owned agent. The run lease
renewal writes the session heartbeat for each owned runtime. The daemon
registers Codex and Claude Code. Each owned agent has a runtime profile in the
owned pilot (`apps/cli/src/execution/owned-runtime-profile.ts`). The profile
starts the run, opens the provider adapter after the run lease is claimed, and
reopens the run from its checkpoint. A daemon restart ends every owned run.
The next boot claims the lease again and resumes the run from its checkpoint.

## Rollout order

1. **Make one runtime ready for new sessions.** Start with a fresh, local
   Codex session on a device that can run the owned app-server adapter. Register
   that capability on the current daemon boot. Let that adapter accept
   server-assigned conversation IDs and publish `steer-baton-v1` as a ready
   capability. The owned driver runs each fresh session as its own session
   pilot whenever the daemon has its device credential. The daemon work feed
   signals new inbox rows for each ready owned binding of the current run.
   The steer tests set the extra capability directly on the database row.
   Enrollment alone would leave a new session without the intended
   consumer or turn-aware admission.
2. **Enroll new sessions.** A fresh local Codex session enrolls when the
   daemon boot accepts owned Codex sessions. The
   server creates the first binding and head in the same transaction as the
   conversation, before the first send, and schedules no legacy start. Every
   other launch keeps the legacy start. The server admits agent input as queue
   unless the verified sending session holds the owner's grant and the current
   turn is eligible. It checks the grant and turn again before it starts the
   effect. Tests cover creation through each launch route, a granted and an
   ungranted send during an open turn, grant revocation, and the legacy start
   when the boot does not accept owned Codex sessions.
3. **Move the other launch and delivery paths.** Add fenced runtime support
   per adapter and move quick launches, spawns, first-send starts, cloud ends
   of launches, resumes and forks as each path qualifies. Move hosted input
   behind the same delivery lifecycle with the hosted worker as claimant.
   Route prompt replies through the epoch-bound prompt answer path. Test
   startup, reconnect, lost receipts and prompt replay on each path.
4. **Move queue operations and system sends.** Replace the legacy held,
   release, reorder, merge, retry, cleanup and settlement paths with fenced
   transitions. Keep record-only input outside the runnable queue. Check FIFO
   order, stable delivery IDs, sender attribution and single settlement across
   retry, cancellation, account move and transcript replay.
5. **Convert existing runnable sessions and remove legacy delivery.** Stop
   legacy delivery, account for injected or uncertain input, then activate an
   epoch through the quiescence gate. Migrate in bounded batches. Check that no
   runnable session or deliverable row lacks fenced authority before removing
   legacy daemon polling, echo settlement and every `isFencedPendingMessage`
   branch.

The current blockers for the first enrollment are in
`apps/cli/src/execution/codex-owned-pilot.ts`,
`apps/cli/src/execution/runtime-rail.ts`,
`apps/server/convex/lib/execution-work.feed.ts`,
`apps/server/convex/lib/edge/execution.validators.ts` and
`apps/server/convex/lib/execution-daemon.state.ts`.
