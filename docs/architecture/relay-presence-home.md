# A home for session viewer presence

Use the relay for all live presence: session viewers, cursors, draft previews, draft claims, comment typing, and document editor cursors. A relay disconnect can remove a face, a cursor, or a draft preview. A send must survive it.

## What Convex stores

Convex stores no presence. The `doc_presence` table is gone. Every presence signal travels over the relay, and a relay outage shows "Presence unknown" with no Convex fallback.

| Surface          | Hub                                                                   | Signals                                                                      | Grant check                                     |
| ---------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ----------------------------------------------- |
| Session composer | `viewer:<conversationId>`                                             | `presence`, `draft_cursor`, `reading_cursor`, `draft_preview`, `draft_claim` | `checkConversationAccess` (owner, team, shared) |
| Comment thread   | `comment:<conversationId>` or `comment:<conversationId>:<anchor key>` | `presence`, `draft_preview`                                                  | `checkConversationAccess` (owner, team, shared) |
| Document editor  | `doc:<docId>`                                                         | `presence`, `draft_cursor`                                                   | `canAccessDoc` (workspace key)                  |

The anchor key is a short hash of the thread anchor, because a file thread anchor holds characters that a hub ID cannot hold (`lib/doc-presence-hub.ts`). The web asks `relayGrants.docPresenceTarget` for the hub of a comment or document ID and never builds it.

The server cannot see draft text, so it cannot prove who wrote a part of a joint turn. A link collaborator's joint send goes out wrapped in the sender's name.

Whole-body document writes from the CLI refuse while a person types. The server uses the newest editor step: a step that arrived in the last 3 seconds means that more steps can still be in flight (`lib/docBody.ts`).

Other Convex records serve different features. `user_presence` supplies desktop activity for push policy and an access-checked session indicator for the team roster. `live_presence` serves artifact cursors and selections. Follow mode uses `view_states` for a leader's current position while a follower has a live lease. `apps/server/convex/pushRouter.ts:94`, `apps/server/convex/livePresence.ts:18`, `apps/server/convex/follow.ts:132`.

## Who gets relay grants

`RelayPresenceProvider` is active whenever `VITE_RELAY_URL` is configured (the `VITE_RELAY_PRESENCE` and `VITE_RELAY_TOKEN_DELTAS` flags have been removed). It offers one relay client per authenticated window, pauses when the window is hidden or offline, and subscribes to both session viewer presence and live `token_delta` reply streams. `apps/web/components/relay-presence-provider.tsx:16`, `apps/web/lib/relay-presence-config.ts:1`.

The current mint already covers assigned co-owners, teammates with full content access, and signed-in share-link redeemers (`shared` tier). Signed-in share-link redeemers seeing live viewer presence and resolved viewer identities matches the decided View rung. `apps/server/convex/relayGrants.ts:103`, `apps/server/convex/privacy.ts:200`, `apps/server/convex/privacy.ts:228`, `apps/server/convex/privacy.ts:276`, `apps/server/convex/docSync.ts:35`.

For viewer presence, use an isolated session hub with an ID such as `viewer:<conversationId>` under the existing session hub kind. Mint that ID on the server from the canonical conversation ID after `checkConversationAccess`. Keep the existing mint policy for the original hub. A relay grant permits subscription to the entire named hub, regardless of its publish list. Reserve the prefix for this mint purpose. Issue publish rights on `viewer:` hubs only for `presence`, `draft_cursor`, `reading_cursor`, `draft_preview`, `draft_claim` (to viewers) and `token_delta` (to the session-owning machine). The `doc:` and `comment:` prefixes are reserved the same way. `packages/relay-contract/src/authorization.ts:31`, `packages/relay-contract/README.md:24`, `packages/relay-contract/README.md:114`.

| Viewer                                                                                                                      | Viewer hub grant                                                                                                                                      |
| --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runner and assigned co-owners                                                                                               | Yes. These roles already have conversation content access and can announce presence.                                                                  |
| Teammate with full content access                                                                                           | Yes. The team visibility rule permits their transcript access.                                                                                        |
| Signed-in guest with a current share redemption or mention read grant                                                       | Yes. Matches the decided View rung. Separate send approval still controls delivery.                                                                   |
| Anonymous link holder, summary-only teammate without another grant, revoked viewer without another grant, or unrelated user | No. A valid session identity and conversation content access are both necessary. A raw share token and a send-only grant do not satisfy these checks. |

Recheck access on every mint and renewal. Keep the current 60-second ceiling and cap grants at the authentication deadline. Use a 15-second ceiling for the shared tier. On access loss, the client clears the hub and releases the grant. An omitted hub in a refresh does not revoke an existing grant. The relay stops traffic at expiry even if the client fails to release it. The up-to-15-second window after revocation for the shared tier is accepted for now. `apps/server/convex/relayGrants.ts:16`, `apps/server/convex/relayGrants.ts:66`, `packages/relay-contract/README.md:46`.

### Budgets and windows

- One token carries up to 16 grants. One connection carries up to 256 live hubs. Each user gets 120 mint requests per minute across all windows. The relay allows eight connections per authenticated subject by default. It returns `hello.unavailable` when a ninth connection tries to join at that cap. `packages/relay-contract/src/authorization.ts:13`, `apps/server/convex/relayGrants.ts:16`, `apps/server/convex/relayGrants.ts:90`, `apps/relay/src/config.ts:69`, `packages/relay/src/relay.ts:110`, `packages/relay/src/connection.ts:307`.
- Each window subscribes to `viewer:` hubs only for the sessions it shows. Run any inbox-wide subscription only on the elected sync host through `useIsSyncHost()`. When `VITE_RELAY_URL` is configured and the server or `mint` answers `unavailable` or `rate_limited`, cancel automatic retries for that view and show "Presence unknown" (there is no Convex fallback). Render nothing only when the web build has no relay URL configured. Resume on a new eligible view or an explicit recovery signal. `apps/web/hooks/use-sync-role.ts:17`.
- Renew a 15-second shared-tier grant every 10 seconds. Batch shared-tier hubs separately from 60-second hubs because one token carries one expiry. A full 15-second batch costs six steady-state mints per minute per window, plus the initial request and any reconnects. `packages/relay-contract/README.md:31`, `apps/server/convex/relayGrants.ts:81`.

### Display identity, live updates, and token streaming

Relay viewer frames identify a user by `user_id`. The facepile, carets, and reading marks also need a name, color, and avatar. Use the roster first. For other IDs seen on the hub, use a batched Convex query scoped to the conversation. Check that the caller and every requested user pass `checkConversationAccess` for that same conversation. Return only name, color, and avatar for eligible IDs. Omit inaccessible users. Clear cached identities on access loss or account change. `packages/relay-contract/src/frames.ts:81`, `apps/web/components/collab-composer.tsx:123`, `apps/web/components/conversation/ReadingMarks.tsx:45`.

Use the relay’s authenticated subject and connection ID. Track sequence and TTL per connection, hub, and signal type. Drop stale updates and clear one connection on leave or expiry. Count a person as present while any of their connections remains active. Apply a draft cursor only at its matching revision and a reading cursor only to its matching message. The relay keeps no replay buffer and the default signal TTL is 15 seconds. Republish presence and each active reading and draft cursor every 10 seconds. Publish the current values on subscribe and reconnect. The receiver sets `anchor_at` from its clock when it first sees a position or when that position changes. Refreshes at the same position keep that timestamp. `packages/relay-contract/src/frames.ts:34`, `packages/relay-contract/README.md:137`, `packages/relay-contract/README.md:160`, `apps/relay/src/config.ts:60`.

Owned Codex app-server sessions publish live `token_delta` frames over the relay; non-owned Codex app-server sessions no longer stream partial text and instead show messages on item or turn completion (owned sessions replace them).

## Rollout state

The rollout flags are gone. Viewer presence, draft previews, draft claims, comment typing, document editor cursors, and streaming token deltas run over the relay whenever `VITE_RELAY_URL` is configured. Without a relay URL, the web shows no presence. If the server returns a valid `/edge/v1/hello` policy with neither relay capability, the daemon negotiates once and closes the relay client without retrying.
