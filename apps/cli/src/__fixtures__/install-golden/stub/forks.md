
## Forks & Sessions

Delegate nested workers, hand off independent inbox threads, or run a prompt. For delegated implementers, reviewers and audits that report back to you, use `swarm spawn --subagent -- "<task>"`: workers nest under this session on any agent backend. Each settling worker wakes you; `swarm sessions <id> --until` waits for them. Plain `swarm spawn` and `swarm fork` create independent inbox threads: use them only when the human asks for threads they will steer separately. A label or plan binding does not nest a worker. `swarm exec` is print mode for every harness: run a prompt, print the result, exit. `swarm switch` continues this session under a different agent or model, without forking.

Run `swarm guide forks` for the commands and flags. The guide ships inside the binary you run, so it always matches the `swarm` that will execute them.
<!-- cast @VERSION@ -->
<!-- /swarm-forks -->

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
