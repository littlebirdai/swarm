# Owned ACP runtime

The provider adapter drives agents that speak the Agent Client Protocol (ACP)
over stdio through one shared dialect. Grok is the first owned agent on this
rail. Gemini, OpenCode, and other ACP agents plug in with a small profile.

## Generic ACP profile

An ACP profile in `packages/provider-adapter/src/acp-profile.ts` describes one
agent without changing the protocol loop:

- `binary`: the executable name.
- `args`: the static arguments that start ACP over stdio.
- `capabilities`: the provider capabilities the agent supports (`own`,
  `interrupt`, `prompts`, `resume`).
- `updateMethods`: optional extra JSON-RPC notification methods that carry
  session updates in addition to `session/update` (for example,
  `_x.ai/session/update` for Grok).

`packages/provider-adapter/src/options.ts` resolves the profile from the
caller-supplied `acp` option or from the built-in profile table for Grok. When
the caller passes a `receiptJournal`, `providerOffer` adds `receipts` to the
offered capabilities. `packages/provider-adapter/src/effect.ts` routes every
owned ACP provider to `openAcp`.

## Durable delivery receipts

`packages/provider-adapter/src/acp-session.ts` uses
`packages/provider-adapter/src/provider-receipts.ts` to track fenced deliveries:

1. Before sending `session/prompt`, `steer` checks the receipt journal for a
   committed or pending record of `delivery_id`. A committed record returns
   `duplicate` with the stored receipt and writes nothing to the agent.
2. When the agent confirms the turn (through `user_message_chunk`, the first
   `agent_message_chunk` or `tool_call`, or a successful `session/prompt`
   response), the adapter records the receipt in the journal and emits a
   canonical `receipt` event.
3. If `session/prompt` fails with an RPC error before confirmation, the adapter
   releases the pending reservation without recording a receipt.
4. On `session/load`, the adapter exposes previously recorded receipts on
   `recoveredReceipts` and replays receipts for `inDoubtDeliveryIds`.

## Prompts and checkpoints

`session/request_permission` requests emit `prompt.opened` events and stay in a
pending map indexed by prompt ID. `answer` maps canonical permission answers to
ACP option outcomes and emits `prompt.settled`. `getPendingPrompts` returns the
open prompt IDs and turns so the daemon can reconcile prompt cards after a
reconnect.

The checkpoint is the ACP `sessionId` returned by `session/new`. Reopening a
session calls `session/load` with that checkpoint.

## Daemon and server integration

The daemon loads the ACP owned profile dynamically inside the execution modules
so `apps/cli/src/daemon.ts` adds no lines or static imports. The daemon checks
the installed agent version before offering the agent in `owned_agents`. The
server enrolls fresh local launches on the `acp` transport only when the
registered daemon boot offers that agent.
