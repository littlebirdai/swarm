# Owned ACP runtime

The provider adapter runs Agent Client Protocol (ACP) agents over stdio.
It supplies a built-in profile for Grok. Callers can supply a profile for other
ACP agents, such as Gemini or OpenCode.

## Agent profiles

An `AcpProfile` specifies the provider identity, executable, arguments, and
capabilities. It can also specify notification methods in addition to
`session/update`. For example, Grok also uses `_x.ai/session/update`.

A custom profile must match the requested agent and version. For an unknown
agent or a mismatched profile, the adapter offers no capabilities. The adapter
offers `receipts` only when the profile offers `own` and the caller supplies a
receipt journal.

## Session lifecycle

The transition table in `acp-state-machine.ts` controls the session phase, the
active turn, its receipt phase, and the open permission prompts. Only an idle
session starts a new turn. A session that requests cancellation waits for the
original prompt RPC to finish before it starts another turn. A close request
clears the active turn and prompts before the adapter stops the process.

Unknown updates increase the unknown payload count. The adapter keeps the raw
frame and continues to process the turn.

## Delivery receipts

- A committed delivery ID returns `duplicate` with the receipt. An ID with a
  pending reservation returns `in-doubt`. Neither case writes to the agent.
- A user chunk, an agent chunk, a tool call, or a successful prompt result can
  confirm delivery. The adapter stores the receipt before it emits a receipt
  event.
- An RPC rejection before confirmation releases the reservation. An ambiguous
  response, cancellation, close, or process exit leaves the unconfirmed
  delivery in doubt.
- Without a journal, a successful write returns `in-doubt` with reason
  `best-effort`.
- On `session/load`, the adapter returns journal entries in
  `recoveredReceipts`. It also emits receipts for entries that match
  `inDoubtDeliveryIds`. An ID without a matching entry stays in doubt.

## Permission prompts

`getPendingPrompts` supplies open prompt IDs and turn IDs for reconciliation.
Answers for unknown or settled prompt IDs leave open prompts unchanged. An
unmatched option ID selects `reject_once` when the agent supplies that option.
Otherwise, the adapter returns a cancelled outcome to the agent. Cancellation,
turn completion, close, and process exit clear open prompts.
