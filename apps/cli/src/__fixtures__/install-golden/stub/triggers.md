
## Triggers

Delayed, recurring, and event-driven agent runs (swarm trigger). Adds `swarm trigger` so agents can queue follow-up work. For example, an agent finishes a PR and sets a trigger to "check CI in 30m", and the follow-up runs later in the same session, or in a fresh linked session with --spawn. Agents only set triggers when they have a reason to.

Run `swarm guide triggers` for the commands and flags. The guide ships inside the binary you run, so it always matches the `swarm` that will execute them.
<!-- cast @VERSION@ -->
<!-- /swarm-tasks -->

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
