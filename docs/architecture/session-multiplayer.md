# Multiplayer inside a session (ct-57531)

Two or more people in one session see each other's words before they land, send together, steer one queue, see where the others are reading, and take suggestions from people who may not send. Presence rides the relay viewer hub `viewer:<conversationId>`. The queue rides the pending message row. Presence writes nothing to Convex.

## Presence: relay viewer hub `viewer:<conversationId>`

`hooks/useDocPresence.ts` publishes relay signals for the doc id `compose:<conversationId>`. It sends a draft preview only while someone else is present, or always for a link collaborator. Convex mints the hub grant after `checkConversationAccess` (`relayGrants.mint`). The relay keeps no history. Each signal expires after 15 seconds unless the sender refreshes it.

| signal                                    | sent by                                                            | read by                                                                                     |
| ----------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `presence` with `in_draft`                | each composer, every 10 seconds                                    | faces everywhere (`PresenceAvatar`), the shared draft (`useSharedDraft`)                    |
| `draft_preview` `{text}`                  | the composer, 250 ms after the draft changes                       | `GhostDrafts`, `CollabPresenceBar`                                                          |
| `draft_cursor` `{revision, anchor, head}` | the composer while its box is in the shared draft                  | `SharedCarets`                                                                              |
| `reading_cursor` `{message_id, offset}`   | the client, at most twice a second, only when someone else is here | `ReadingMarks` in the scroll gutter                                                         |
| `draft_claim` `{user_id, text, how}`      | whoever sent or took someone else's draft                          | that author's composer clears the claimed words and says who took them (`useJointComposer`) |

Names and faces come from the roster, else from `relayGrants.viewerIdentities`. Whether a person may send comes from `relayGrants.viewerSendRights`, which uses `canSendProductMessage`. A draft from a person who may not send shows as a suggestion.

Surfaces reading presence: `CollabPresenceBar` (one-line strip, "Send together" button), `GhostDrafts` (each other person's full draft at the transcript tail, with accept buttons on suggestions), `ReadingMarks`. Only `useComposerPresence` broadcasts; the others use the read-only `usePresenceRows`.

## Joint turns: `messages/src/jointMessage.ts`

A turn written by several people is consecutive `<user-message from="Name">` parts, the same wrapper a single direct send uses, so the agent reads one instruction that names every author. `classify.ts` turns it into one `direct_user` bubble naming all authors and `JointParts` draws each part under its name.

- **Send together** (`lib/joint-send.ts`): the presence strip publishes others' drafts as candidates; the button or ⌘⌥↵ arms the composer, and `MessageInput`'s own submit folds them in (`takeJointSend`), so images, quotes and the pending row behave as for any send. The sender then writes claims (`how: "joint"`).
- A link collaborator's joint send goes through `sendSessionMessage` with `direct`. The server holds no drafts, so it cannot prove that a part names its real author. It wraps the whole body in the sender's name.

## The shared queue: `pending_messages`

`getConversationPendingMessage.inflight` lists every waiting row, from every sender, in queue order (`queue_at ?? created_at`, `convex/lib/sessionQueue.ts`), with the author's name and face, for anyone who can read the session. The web reads it from `pendingMessageStatus[conv].inflight` (registered with `deepFields: ["inflight"]`: the engine skips nested arrays otherwise and a new queued row behind the same head never landed).

- **Queue for later** (⌘↵, both composers) creates a row with `status: "held", queued: true`. Ordinary sends do not release it; `managedSessions.applyAgentStatus` releases queued rows when a turn ends (`releaseQueuedRows`), and "Send now" releases at once. Enter keeps its mid-turn delivery (Claude takes it at the next tool step), by decision sd-462.
- **Reorder** sets `queue_at` between the new neighbours; the daemon's head-of-queue pick (`headOfEachQueue`) uses the same order. **Merge** folds the later row into the earlier as a joint turn and cancels it with `merged_into`.
- Held rows never count as late: the primary row skips them and `inFlightPending` ignores them, so no "unresponsive" banner or auto-resume. They show only in `SharedQueue`, not as transcript bubbles, until released.

## Share a terminal screen

A teammate sees the terminal screen of a session only on the Type rung. Only the machine owner grants Type. The grant review says that automatic hiding can miss secrets.

A teammate on Type opens **Team terminal** in the session and chooses **Watch terminal**. The machine owner opens **Team terminal** to see who watches, and chooses **Stop** beside a name to lower that person to Drive. The watch ends in the same write.

Deploy the Convex server changes before the web client that calls the team terminal endpoints.

## Idle rungs and share links

The server configuration sets the idle times: `PARTICIPANT_DRIVE_IDLE_MS` and `PARTICIPANT_TYPE_IDLE_MS` (15 minutes each) and `SHARE_LINK_LIFETIME_MS` (7 days). `participantLapseSettings` in `apps/server/convex/lib/participant-rungs.rules.ts` reads them. No other timer ends a rung or a link.

A cron job runs `participantLapse.sweep` each minute. It reads only the Drive and Type rows whose `active_at` is older than the idle time. For each row it reads the activity that the server already records:

- Drive: a held steer lease, an open turn that the person started and whose baton is not converted, the person's newest message in the session, or their newest answer to a routine prompt. Each is one indexed read (`by_conversation_from_user_created` on `pending_messages`, `by_conversation_actor` on `edge_prompt_answers`).
- Type: a held terminal input lease, or a terminal watch lease that is not revoked.
- Both: the end of a lease, a baton or a watch. When a steer or terminal lease ends, when a turn that a person started closes or its baton converts, and when a watch lease row is deleted, the writer copies the end time into `active_at` of that person's row (`apps/server/convex/lib/participant-activity.state.ts`). This is one write for each end, never one for each renewal.

If the person was active, the sweep moves `active_at` forward. If not, the sweep removes the rung, so the person has the default rung again (Drive for a teammate, View for a link viewer), and it ends the leases above that rung. Renewals, keystrokes and heartbeats write nothing for this.

A share link is live while its last use is newer than the lifetime. The last use is the later of the time the owner turned the link on (`share_token_at`) and the newest redemption (`share_redemptions.used_at`, written each time a signed-in viewer opens the link). `shareLinkLive` in `apps/server/convex/lib/share-link-life.rules.ts` decides it at read time for the access check and for each lookup by token. A link of a session pinned to the owner's public profile does not expire. When the owner unpins the session, its link starts a new lifetime. Each reader that hands the token out (the session's own read, a shared worker, the session links of the CLI, bookmarks and message links) uses `liveShareToken`, which returns null for an expired link. Thus an expired link shows as off, and sharing again or pinning mints a new token. The phone redeems the link each time a signed-in viewer opens it.

## Testing with two people

`swarm app as-user` only re-signs the desktop app. Two people in one Chrome: run a second origin (`127.0.0.1` beside `localhost`, separate storage), mint a session with `apps/server/run.sh verification:mintSession '{"email":…}'`, set the two `__convexAuth*` localStorage keys, and join by share link. Background tabs stall timers and animation frames, so presence heartbeats and reading anchors lag there; a Web Worker clock calling `updatePresence` stands in during a test. Unit tests: `messages/test/jointMessage.test.ts`, `web/lib/jointSend.test.ts`, `web/lib/sharedQueue.test.ts`, `web/store/__tests__/sharedQueueSync.test.ts`, `convex/pendingMessages.sharedQueue.test.ts`.

## Simulation of the turn baton and relay

The multiplayer simulator covers the proposed turn baton, takeover fence, relay outage, and late join. It checks who drives, which messages reach the agent, and what stays in the composer. It also checks a budget of zero extra writes for a solo session. The scenarios run against an in-memory contract. See the [collaboration scenarios](multiplayer-sim-harness.md#collaboration-contracts).

### Terminal lifecycle events

A run grant advertises terminal lifecycle support. The machine appends a start and an
end for a watched pane through the run's ordered event writer. Convex
retains the latest 128 pane instances per run for up to seven days from
each pane's last recorded transition. Screen content and input are outside
those records. The writer retries an unconfirmed terminal event once
with its original sequence, at least one second after the first failure.
If the server rejects it or the retry fails, the writer sends the
provider event on its own with the abandoned sequence number. Convex
advances past the abandoned slot in the same write as the provider event
and preserves any terminal event it already recorded there. A pane can
still end if its first start request lost its response. Once Convex
records an end, it refuses new starts for that run and pane instance.

Existing daemons and legacy terminal watches keep their current frame
protocol. Legacy watched sessions have no canonical run claim and emit no
durable terminal events. Coverage expands as the fenced execution rollout
gives those sessions a run and an event writer.
