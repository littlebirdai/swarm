# @swarm/cli

The `swarm` CLI — syncs coding agent conversations (Claude Code, Codex, Cursor, Gemini) and queries them from your terminal or from inside agent sessions.

## Install

```bash
curl -fsSL swarm.littlebird.ai/install | sh    # macOS / Linux
irm swarm.littlebird.ai/install.ps1 | iex      # Windows
```

## Setup

```bash
swarm auth     # authenticate via browser (works over SSH too)
swarm setup    # auto-start on login
swarm start    # start the sync daemon
```

## Commands

### Search & Browse

```bash
swarm search "auth"                # team-wide search
swarm search "bug" -g -s 7d        # global, last 7 days
swarm feed                         # browse recent conversations
swarm read <id> 15:25              # read messages 15-25
swarm read <id> --ask "<question>"  # answer from one session, with line citations
```

### Live Sessions

```bash
swarm sessions                     # work-state snapshot (needs input / working / idle)
swarm sessions -w                  # stream state changes live
swarm send <id> "text"             # message another session
swarm exec "summarize this repo"   # print mode: run a prompt, print, exit
swarm spawn "audit the auth flow"  # start a session in the inbox
swarm resume auth bug              # search history and resume the match
swarm herd                         # live agents in herdr: a tab each, live state
swarm fork --from 15               # branch a conversation from a message
swarm tree <id>                    # show a conversation's fork tree
swarm accounts                     # save/switch/remove Claude Code account profiles
```

### Analysis

```bash
swarm diff <id>                    # files changed, commits, tools used
swarm diff --today                 # aggregate today's work
swarm summary <id>                 # goal, approach, outcome, files
swarm context "implement auth"     # find relevant prior sessions
swarm ask "how does X work"        # query across sessions
swarm blame src/auth.ts            # which session wrote each line
swarm similar --file src/auth.ts   # sessions that touched a file
```

### Tasks, Plans & Triggers

```bash
swarm task create "Fix bug" -p high
swarm plan create "Overhaul" -g "goal"
swarm plan orchestrate <id>        # run plan tasks in waves across agents
swarm overview                     # top-down view of plans and tasks
swarm trigger add "Check CI" --in 30m
swarm trigger add "Audit deps" --every 1d --spawn   # fresh session per run
```

### Handoff & Tracking

```bash
swarm handoff                      # generate context transfer doc
swarm handoff --to codex           # continue this session's work in a new session on another agent (or --model opus); links both, pins this one done
swarm bookmark <id> <msg> --name x # save shareable link
swarm decisions add "title" --reason "why"
swarm learn add "name" --description "pattern"
```

### Common Options

- `-g` - global (all projects)
- `--mine` / `-m <name>` - scope to yourself / a team member
- `--label <name>` - sessions filed under a label
- `-s`, `-e` - start/end time (7d, 2w, yesterday)
- `-p` - page number
- `-n` - limit results

## Development

Run the CLI from source code:

```bash
# Option 1: Use bun directly
bun run src/index.ts <command>

# Option 2: Install local wrapper (recommended)
ln -sf $(pwd)/scripts/swarm-local ~/.local/bin/codecast
```

The wrapper runs from source, so changes take effect immediately without rebuilding.
