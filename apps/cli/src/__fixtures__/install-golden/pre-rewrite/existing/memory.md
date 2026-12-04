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

## Memory

You are one session among many. Past conversations contain valuable context about decisions, patterns, and prior work. Search proactively and liberally - when starting tasks, debugging issues, or when the user references previous work. Parallelize searches when exploring multiple topics.

```bash
# Search & Browse (default: team scope from current directory)
swarm search "auth"                # team-wide search
swarm search "auth" --mine         # only my sessions
swarm search "auth" -m samvit      # specific member
swarm search "auth" -g -s 7d       # all teams, last 7 days
swarm feed                         # team feed
swarm feed --mine                  # only my sessions
swarm feed -m samvit               # specific member
swarm feed --state needs-input     # filter feed by work state
swarm feed --label api             # sessions I filed under a label (search/sessions take --label too)
swarm read <id> 15:25              # read messages 15-25
swarm read '<share-url>#msg-<id>'  # read a window around a linked message (-c N for context size)
swarm link <id> [line]             # mint a deep link to any object (session+line→message, ct-/pl- task/plan, --type doc)

# Explore sessions — 3 axes: QUERY (which) × CONTENT (state | --messages) × LIVENESS (snapshot | -w)
swarm sessions                     # state snapshot, grouped most-actionable-first
swarm sessions -w                  # live change stream: one line per work-state change, silent otherwise
swarm sessions -w --json           # …as NDJSON: {"event":"new"|"transition"|"gone","id","from","to",…}
swarm sessions <id> [<id>…] -w     # watch an explicit set of sessions (ids also narrow the snapshot)
swarm sessions --label fleet -w    # watch every session filed under a label
swarm sessions --state needs-input # narrow to one state (also --team, -m <name>; with -w, new/gone events fire on enter/leave)
swarm sessions --labels            # my labels + counts, current project (--by-label groups, --label <name> filters, -g all projects)
swarm sessions --messages -w       # follow MESSAGES across my live sessions (multi-session)
swarm sessions <id> --messages -w  # …focused on one session
# ORCHESTRATE a fleet: spawn workers under a label, run the watch in the background, act on events.
#   swarm spawn --label fleet "task A" "task B"
#   swarm sessions --label fleet -w --json     ← emits {"event":"transition","to":"needs_input",…}
#   worker flips to needs_input = finished or blocked → swarm read <id>, then swarm send <id> "next step"
# The -w stream prints nothing until something changes, so wake-on-output is a reliable signal.
# Event states use underscores ("needs_input"); the --state flag accepts either form.
# --state: working | needs-input | idle | pinned | live (also works on swarm feed)
# needs-input = ball in your court (finished turn, open question, permission prompt, dead with
# output) — same as the web inbox's NEEDS YOU. idle = blank sessions with nothing to act on.
# A finished turn with a live background task/Monitor stays WORKING (status "waiting") —
# the harness re-invokes the agent when the task ends, so don't wait on needs-input for it.

# Labels — personal filing. File a session under a name, then filter by it
# (swarm sessions/feed/search --label <name>). A session carries at most one label.
swarm label set api <id>           # file a session under "api" (creates the label if new)
swarm label set api                # …file the CURRENT session
swarm label ls                     # my labels with session counts
swarm label clear <id>             # unfile a session (drop its label)
swarm label rename api backend     # rename a label (its sessions follow)
swarm label rm api                 # remove a label (its sessions become unlabeled)

# Analysis
swarm diff <id>                    # files changed, commits, tools used
swarm diff --today                 # aggregate today's work
swarm summary <id>                 # goal, approach, outcome, files
swarm context "implement auth"     # find relevant prior sessions
swarm ask "how does X work"        # query across sessions

# Handoff & Tracking
swarm handoff                      # generate context transfer doc
swarm bookmark <id> <msg> --name x # save shareable link
swarm decisions list               # view architectural decisions
swarm decisions add "title" --reason "why"
```

Common options: --mine (just me), -m <name> (member), --label <name> (my label), -g (all teams), -s/-e (time range), -p (page), -n (limit)
<!-- /swarm-memory -->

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
