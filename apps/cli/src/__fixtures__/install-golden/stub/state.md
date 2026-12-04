
## Thread state

A pinned, agent-maintained status per thread (swarm state). Adds `swarm state "…"` so an agent keeps a short pinned state on its session: what it is working on, whether that work is in progress, blocked on you, or done, and the detail behind it. It shows above the composer and on the inbox card, and the status colors the row, so blocked and finished sessions stand out in the list. The agent rewrites it as the work moves; the dashboard shows how far the thread has run since it was last written, so a neglected one reads as stale rather than current.

Run `swarm guide state` for the commands and flags. The guide ships inside the binary you run, so it always matches the `swarm` that will execute them.
<!-- cast @VERSION@ -->
<!-- /swarm-state -->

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
