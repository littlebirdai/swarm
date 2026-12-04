# My project

User prose that lives ABOVE every codecast block. An install must leave this
byte-identical.

## Messaging

STALE MESSAGING BODY — a short stand-in for whatever an older CLI wrote here.
Installing the `messaging` snippet must replace this block rather than stack a
second copy under it.
<!-- /swarm-messaging -->

## House rules

A user's own section sitting BETWEEN two codecast blocks. Nothing may move it.

## Referencing objects

Every codecast object has a short ID. Written anywhere (a message, comment, doc or prompt), it renders as a live reference: title, state and a link.

| Object  | Short ID  | Where to find it |
|---------|-----------|------------------|
| Session | `jx7c6zk` | `swarm feed`, `swarm search`, `swarm context` |
| Task    | `ct-4102` | `swarm task ls`, `swarm task ready` |
| Plan    | `pl-88`   | `swarm plan ls` |
| Trigger | `tr-42`   | `swarm trigger ls` |
| Doc     | `doc:<id>` | `swarm doc ls`, `swarm doc search` |
| Call    | `cl-42`   | `swarm calls` |
| Flow    | `flow:change` | `swarm flow ls` |
| Deploy  | `dp-1972` | `swarm line deploy targets` |

Write the bare ID by default (`Filed under ct-4102.`); it reads as a sentence and renders in full. A flow ID alone on a line draws the flow, each step open to its prompt. Write `@[Title id]` (`@[Fix the auth race ct-4102]`) when the sentence needs the name. Never paste a 32-character internal ID: it renders as a blob, and every command takes the short one.
<!-- cast @VERSION@ -->
<!-- /swarm-references -->

## Deploy notes

The last user section. It follows the codecast blocks, so anything that cuts a
block by "everything to end of file" destroys this paragraph.

## Memory

You are one session among many. Past conversations hold the decisions, patterns and prior work you need, so search them before you rebuild context: when starting a task, when debugging, and whenever the user refers to earlier work. Run several searches in parallel for different angles. When the question is what happened or what was decided before, search sessions first; your harness's own memory notes supplement that record and never replace it. To learn what one session concluded, including this one, ask it instead of paging through it: the answer cites its lines and flags anything reversed later. Agent commits carry a `Swarm-Session` trailer, so `git log` and `swarm blame` lead from code back to the conversation that wrote it. Record each decision once settled, with the files it governs.

```bash
swarm search "auth"                 # filters: file:<path> commit:<sha> pr:<n> label: author: after:7d; --mine, -g all teams
swarm read <id> --ask "<question>"  # one session's answer with line citations; no id = this session
swarm read <id> 15:25               # messages 15 to 25; -n 5 the last 5; --grep "<text>" finds lines
swarm context "implement auth"      # prior sessions relevant to a task
swarm feed                          # what the team is doing now
swarm sessions <id>… --until        # wait until they settle
swarm diff <id> | summary <id> | blame <file>
swarm decisions --touching [range] | add "title" --reason "why" --files <paths>
```

States: `needs-input` (a human acts), `working`, `dormant` (waiting on an automatic wake), `done` (delivered), `idle` (unused). `swarm guide memory` has the full command reference.
<!-- cast @VERSION@ -->
<!-- /swarm-memory -->
