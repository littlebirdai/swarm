# Provider adapter

Use `@codecast/provider-adapter` for the Promise API or
`@codecast/provider-adapter/effect` in an Effect service. The registry
supports Grok 1.0.13 over ACP, Codex 0.153.4 over app-server, and
Claude Code 2.1.319 over stream-json on POSIX.

The machine service emits `session.started` and passes the last durable
sequence as `afterSeq`. The adapter starts its events after that sequence.

Read events with one consumer. Close the owned session to stop the
provider's process group. The adapter signals the group once, at scope
close or when the leader exits, whichever happens first.

A clean ACP write returns `in-doubt` because ACP provides no durable
delivery receipt. A prompt reply can still end its turn after a timeout.
The raw sink receives original provider frames, which can contain secrets.
The adapter redacts the stderr callback and provider error messages.

ACP permission prompts show up to 16 choices in provider order. The adapter
keeps IDs verbatim, skips blank or oversized IDs, and shows the first
occurrence of a duplicate ID. It redacts labels and the summary, joins
lines with spaces, and trims labels to 128 code units and the summary to 500. A missing or blank label becomes `Option N`. Only recognized ACP
kinds appear on choices. If no ID fits, the prompt omits the options list.
Send `{ "option_id": "…" }` to select a displayed choice. Semantic allow
and deny can also select valid provider IDs beyond the display limits.

## Observed transcripts

Set `transcript` in the options to observe a transcript file. Supply a
reader (open, identify and watch a path), a decoder that turns lines or the
whole document into records with stable IDs, and an optional pane paste.
The session follows appends, rotation and truncation, drops repeated record
IDs, and resumes from `checkpointAt(seq)`. A paste returns `in-doubt`.
Interrupt and answer are unsupported.
[Cutover notes](../../docs/architecture/provider-adapter-cutover.md#terminal-transcripts-and-paste)

## Codex app-server

The adapter checks the version with `initialize`, sends `initialized`,
then starts or resumes one thread per process. Set model, sandbox, approval,
and provider config in `StartSpec.options`. New turns restate the sandbox
supplied by the server. Resume uses the server's policy.

RPCs acknowledge steer and interrupt against the expected turn. Only
`turn/completed` or exit ends the turn. An RPC acknowledgement alone leaves a
send `in-doubt`.

Supply a `receiptJournal` in `ProviderAdapterOptions` to enable receipts for
persistent threads. The adapter sends `clientUserMessageId` on both start and steer. When a completed
user item echoes that ID, the adapter records its item ID and turn in the
journal. It emits a receipt after the journal commits. If the RPC has already
returned in doubt, the receipt arrives on the event stream. If the item has no
client ID, its text can supply transcript evidence only.

Resume loads committed receipts for the session and checkpoint. Pass
`inDoubtDeliveryIds` to emit the selected receipts once on that open. A
valid retry of a committed delivery returns `duplicate` with no new send.

Controls settle while the consumer waits.
The reader stages 64 frames or 32 MiB. Overflow fails the stream and
reports pending controls as `in-doubt`.

Semantic allow or deny answers command, file change, and permission
prompts. Grants apply to the current turn. Questions and choices appear
in linked context. Send `{ "answers": { "<id>": { "answers": ["…"] } } }`.
The canonical settlement masks secret answers. A server cancellation or
turn end retires the prompt locally. Only a user's answer emits a settlement.

Compared with the [legacy client](../../apps/cli/src/codex-app-server.ts):

- Kept initialization, start and resume, sandbox restatement, local images,
  turn and item notifications, tool output, thread status and name, and
  command, file, and permission approvals.
- The adapter owns one process group per thread and fences controls by
  turn ID. It emits offset-based deltas, canonical messages, tool events,
  and context for output deltas, reasoning, plans, and images. It redacts
  diagnostics. The machine service emits `session.started`.
- The legacy client retains account refresh, restart, quarantine, turn
  recovery, forks, worktrees, hook suppression, policy persistence and
  invalidation, per-turn overrides, transcript grouping, image extraction,
  error banners, dynamic tool requests, and legacy approval RPCs.
- The raw record retains tokens, account notices, diffs, item metadata,
  the `thread/started` notice, commentary phase, and per-message model.

## Claude SDK stream-json

The adapter starts one Claude Code 2.1.319 process on POSIX and checks its
version at initialize. Start uses the `sessionId` option as the session
UUID, or generates one when the option is absent. Resume passes the saved
UUID to `--resume`. Claude loads the conversation on first input. Set
`sessionId`, `model`, `permissionMode`, `systemPrompt`, or
`appendSystemPrompt` in `StartSpec.options`. Permission modes are `default`,
`acceptEdits`, `plan`, `dontAsk`, and `bypassPermissions`. `ProviderAdapterOptions.command` supplies the executable
prefix. The adapter appends the protocol flags and enables persistence.

The [current CLI session](../../apps/cli/src/claudeSdk/session.ts) and the
adapter use the same checkpoint, text and image input, mid-turn `next`
priority, tool prompts, and `/clear` reset. Claude reports the new checkpoint
without a process restart. The adapter uses local turn IDs and canonical
events. Result and lifecycle UUIDs attribute input to a delivery.
Recent repeated IDs in the same process are suppressed.

Supply a `receiptJournal` to enable receipts. Each sent user message has a
UUID. When Claude reports that UUID in a started command lifecycle, an init
frame or a result of the active turn, the adapter records the delivery ID,
the UUID and the turn in the journal. It emits a receipt after the journal
commits. A send returns `in-doubt` until then, and the receipt arrives on
the event stream. A cancelled send that Claude never started releases its
reservation and stays in doubt. Resume loads the committed receipts for the
checkpoint and emits the receipts named in `inDoubtDeliveryIds` once, after
initialize. A retry of a committed delivery returns `duplicate` with no new
send. Without a journal, every write stays `in-doubt`.

A `/clear` gives the session a new checkpoint. The adapter copies the
committed receipts of the active turn to the new checkpoint in the journal
before `getCheckpoint()` returns it and before the checkpoint context event.
No second receipt event is emitted. If the copy fails, the session keeps the
old checkpoint, so a retry finds the receipt and is not sent again. Every
receipt goes under the checkpoint that `getCheckpoint()` reports when the
receipt is written. A delivery that Claude first names on the frame that
changes the checkpoint gets its receipt before the change.

Interrupt returns on its acknowledgement. Queued input can survive it.
Result, idle, or exit ends a turn. Idle without a result emits `no-result`.
Initialize and interrupt replies time out after 30 seconds. Controls
settle while the shared bounded stdout reader waits for event space.

Permission answers use exactly one offered `option_id` or a semantic
`behavior` of `allow` or `deny`. For a single-choice question, use its
displayed `option_id`. Linked context lists IDs and choices for other
questions. Answer with `{ "answers": { "<id>": { "answers": ["…"] } } }`
and include one entry per question. A null answer dismisses a question.
A successful prompt write emits a local settlement and returns `in-doubt`.

The current CLI path retains the reconnectable host, account selection,
launchd, daemon hooks, transcript files, automatic restart, permission
rule persistence, plan-mode restoration, and live model or mode changes.
The adapter keeps other protocol frames in the raw record.

## Harness conformance

`tests/harness-conformance/` runs six scenarios against the installed
provider binaries through the owned adapters. It does not run in CI.

```bash
cd tests/harness-conformance
CODECAST_RUN_LIVE_TESTS=1 bun run check:harnesses
```

The scenarios are:

- `start`: start a session, send a prompt, and receive a completed turn,
  an assistant message, and a receipt when the adapter offers receipts.
- `resume`: send a second prompt on the same session. The reply must
  contain the code word from the first prompt.
- `restart-resume`: close the first process, resume its checkpoint with a
  new adapter, and ask for the code word again.
- `cancel`: interrupt a long turn. The turn must end as interrupted, and
  the process must stop when the session closes.
- `enforced-allow`: allow every permission prompt. The requested file
  must exist.
- `enforced-deny`: deny every permission prompt. The requested file must
  not exist.

The command exits with one of these codes:

- `0`: all selected scenarios passed.
- `1`: one or more scenarios failed. A failure is a protocol or
  enforcement fault, a timeout, or a process that did not stop.
- `2`: no scenario failed, but at least one scenario could not run. The
  causes are a missing opt-in variable, a missing binary, an unsupported
  version, a Codex permission hook outside Swarm, a missing login, or a
  quota or rate limit.

Use `--adapter=claude,codex,acp` and `--scenario=<name>,...` to select
work. Use `--<adapter>-bin=<path>` and `--<adapter>-model=<model>` to
change the binary or model. Claude uses the `haiku` model by default.
Use `--turn-timeout=<ms>` to change the wait for each turn, `--json` to
print the report, and `--keep` to keep the work folders.

Codex refuses to run when `~/.codex/hooks.json` contains a permission
hook. To check Codex on such a machine, set `CODEX_HOME` to a folder that
contains only a link to your `auth.json`.

`test/harness-conformance.test.ts` checks the runner offline. It uses
`test/conformance-fake-cli.ts`, a fake that speaks all three protocols.
Set `FAKE_BREAK` on the fake to make it ignore a denial, write without a
prompt, forget context after a restart, ignore an interrupt, hang, or
report a quota or login error.
