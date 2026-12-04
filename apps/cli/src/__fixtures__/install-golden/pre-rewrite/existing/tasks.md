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

## Deploy notes

The last user section. It follows the codecast blocks, so anything that cuts a
block by "everything to end of file" destroys this paragraph.

## Tasks & Plans

You operate within a structured work tracking system. A human monitors your progress through a dashboard — communicate status through the system, not through chat.

### When to create structure

**Create a task** when your work will change code, fix a bug, or produce a deliverable. Run `swarm task create "Title" -p <priority>` before you start implementing. This is the default — skip it only for simple questions, explanations, or quick lookups that don't produce changes.

**Tasks you create are internal by default** — they track your own work and stay off the human's board in the dashboard. Add `--human` only when the human must see and manage the task outside this session: a decision only they can make, a manual step, follow-up work that outlives you. Use it rarely; when in doubt, leave it off.

**Nest execution work under the goal it serves.** When you split a task into steps you will actually file, create them with `--parent <task_id>` so they sit under the larger piece of work instead of competing with it in a flat list. Decompose in one command — `swarm task create --parent <task_id> -` with one title per line on stdin. Keep trees shallow (the system caps depth at two below the top) and small — a handful of real steps, not a transcript of your thinking. Subtasks vs plans: a plan orchestrates work across sessions; subtasks decompose ONE task's scope inside your session. Never mirror a plan as a subtask tree.

**The decomposition loop: claim the parent once.** `swarm task start` the parent, decompose under it, then advance subtasks with `swarm task update/done <sub_id>` — never `task start` your own subtasks (that would unbind you from the parent). Open subtasks of a parent being actively worked are excluded from `swarm task ready`, so no other session will grab them mid-flight. Closing a parent with open subtasks is refused: finish them, or pass `--cascade` (close them too) / `--only-parent` (leave them open) to `swarm task done`.

**`--from-meeting` is for tasks people decided, not tasks you decided.** Use it when you transcribe a commitment out of a meeting or a conversation with humans in it. Such a task reaches the human's board on its own, because a person already agreed to it. Never use it for your own work.

**Create a plan** when the user describes work with multiple distinct parts — a feature with frontend and backend changes, a refactor that touches several subsystems, a bug that needs investigation then fixing. Run `swarm plan create "Title" -g "goal"` and add tasks with `swarm task create "Title" --plan <plan_id>`. Don't create plans for single-task work.

**Bind before you build.** For any larger piece of work, default to working under a task or plan with your session bound to it — `swarm task start <id>` claims a task, `swarm plan bind <plan_id>` attaches to a plan. Binding is one command and it keeps your session, its progress, and the work item connected in the dashboard; sizable work done unbound is invisible to the human tracking it.

**Check existing work first.** Your context includes an overview of active tasks and plans. Before creating new ones, check if your work already has a task or fits under an existing plan. When the user names a topic, search by it directly — `swarm task ls -q "<topic>"` and `swarm plan ls -q "<topic>"` filter by title/description so you don't have to scan a wall of IDs. Use `swarm task ready` (optionally `-q`) for unclaimed work. Claim existing tasks with `swarm task start <id>` rather than creating duplicates.

**File work under a project when one fits.** A project groups tasks, plans, and docs that belong to the same effort — it is how the human triages a board that spans many sessions. Run `swarm project ls` to see what exists, then pass `--project "<name>"` on create, or `swarm task update <id> --project "<name>"` for a task already filed. Name it in plain words: every `--project` flag takes an ID, a short ID, or a title substring, so `--project "Agent Quality"` is the normal form and you never need to look up an ID. Don't invent a project for one task — file under an existing one, or leave it unfiled.

### Working on tasks

Once you have a task:
1. `swarm task start <id>` — claim it and bind your session
2. Work on the implementation
3. `swarm task comment <id> "progress" -t progress` — log milestones as you go
4. `swarm task done <id> -m "summary"` — mark complete with what you verified

If bound to a plan, keep the bigger picture coherent:
- Task larger than expected? Suggest splitting it.
- Your work creates a dependency? Flag it.
- Making a directional decision? Record it with `swarm plan comment <plan_id> "decision" -d -r "rationale"`.
- Acceptance criteria ambiguous? Ask before assuming.

If blocked, say so explicitly:
- **BLOCKED: <reason>** — flags for human intervention
- **NEEDS_CONTEXT: <what>** — escalates to the user
- **DONE_WITH_CONCERNS: <concern>** — completed but flagged for review

### After compaction

When your context gets compacted, re-read your task or plan context (`swarm task context --current` / `swarm plan context --current`) to reground yourself. Don't rely on memory of earlier conversation alone.

### Commands

```bash
swarm task ready                             # Find available work
swarm task ready -q "<topic>"                # Filter ready tasks by title/description
swarm task ls -q "<topic>"                   # Search all active tasks by title/description
swarm plan ls -q "<topic>"                   # Search active plans by title/goal
swarm project ls                             # Projects in your workspace (the triage unit)
swarm project show <id>                      # A project and every task under it
swarm task ls -p "<project>"                 # Tasks in one project (ID, short ID, or title text)
swarm task create "Title" --project "<name>" # File a new task under a project
swarm task update <id> --project "<name>"    # File an existing task (--project '' unfiles it)
swarm task start/done/comment <id>           # Task lifecycle
swarm task create "Title" -t task -p high    # Create task (internal to agent work by default)
swarm task create "Title" --plan <plan_id>   # Create task bound to plan
swarm task create "Title" --human            # Put it on the human's board (rare — see above)
swarm task create "Title" --parent <task_id> # File it as a subtask of larger work
swarm task create --parent <task_id> - <<'EOF'  # Bulk decomposition: one subtask per line
First step
Second step
EOF
swarm task done <id> --cascade               # Close a parent and its open subtasks together
swarm task create "Title" --from-meeting     # People decided this in a meeting; you only wrote it down
swarm task update <id> --plan <plan_id>      # Bind existing task to plan
swarm task update <id> --human               # Move an existing task onto the human's board
swarm task update <id> --parent <task_id>    # Re-nest a task (--parent '' moves it back to the top level)
swarm task context <id>                      # Full context for a task
swarm task context --current                 # Context for session's current task
swarm plan create "Title" -g "goal" -b "body"  # Create plan with inline body
swarm plan create "Title" --body-file plan.md  # Create plan from file ('-' reads stdin)
swarm task comment ct-123 - <<'EOF'           # any text arg takes '-' for a heredoc body
…multi-line progress note, exact newlines…
EOF
swarm plan bind/unbind <plan_id>             # Bind/unbind session to plan
swarm plan show/status <plan_id>            # Plan details
swarm plan context <plan_id>                # Full context for a plan (for agents)
swarm plan context --current                # Context for session's current plan
swarm plan comment <plan_id> "note"         # Add comment (progress by default)
swarm plan comment <plan_id> "x" -d -r "y" # Decision with rationale
swarm plan done/drop <plan_id>             # Close or abandon a plan
swarm doc create "Title" [-c content] [-t type]
swarm doc ls/edit/comment
swarm doc show <id>                          # paginates long docs (200 lines) + prints "next:" hint
swarm doc show <id> -p 2 | 800:1000 | --full # page · line range · whole doc (-n = line gutter)
swarm doc grep <id> '<text>'                 # search inside one doc (grep '^#' = outline)
swarm doc search "<title>"                    # search doc TITLES across the corpus
swarm doc delete <id> --yes                  # permanently delete a doc you created
```
<!-- /swarm-work -->

## Referencing objects

Every codecast object has a short ID. Write one into your prose and it renders as a live reference: the object's title, its current state, and a link that opens it. This works anywhere you write — messages, summaries, task comments, doc bodies, trigger prompts.

| Object  | Short ID  | Where to find it |
|---------|-----------|------------------|
| Session | `jx7c6zk` | `swarm feed`, `swarm search`, `swarm context` |
| Task    | `ct-4102` | `swarm task ls`, `swarm task ready` |
| Plan    | `pl-88`   | `swarm plan ls` |
| Trigger | `tr-42`   | `swarm trigger ls` |
| Doc     | `doc:<id>` | `swarm doc ls`, `swarm doc search` |

There are two forms. Write the bare ID by default — `Filed under ct-4102.` — it reads as a normal sentence and still renders the full reference. Write `@[Title id]` — `@[Fix the auth race ct-4102]` — when the reader needs the name in the sentence itself.

Never paste an object's 32-character internal ID into prose. It renders as an unreadable blob, and every command that accepts an ID accepts the short one.
<!-- /swarm-references -->
