/**
 * The command groups that load only when you name them.
 *
 * fastPath.ts describes the shape of the problem: ES imports are hoisted, so a
 * static `import` in index.ts is paid by every invocation, including the ones
 * that never reach the command it registers. index.ts is 18k lines and its
 * static graph was 260 source files and 5.5 MB — `swarm --help`, `swarm state`
 * and a mistyped verb each loaded the browser engine, the worktree backends,
 * the ssh host plumbing and the capability walkers before printing anything.
 *
 * So a group is split in two. Here: the token, its aliases, the positional
 * terms the root help prints, and the description — enough to render
 * `swarm --help` and to answer a typo, and nothing that imports anything. In the
 * group's own module: the real command with its options, its subcommands and
 * its actions, reached through `load()` at the moment argv names the group.
 *
 * The description lives HERE and the group module reads it back
 * (`commandGroup("state").description`), so the line a placeholder renders in
 * the root help and the line the real command renders are the same string
 * rather than two copies that drift. The rest of the help term — the arguments
 * and whether the command takes options — is held to the real registration by
 * commandGroups.test.ts.
 *
 * Two rules keep it lazy, both enforced by bench/bootGraph.guard.test.ts:
 *   - `load()` is a dynamic `import()`, never a static one. That is what keeps
 *     the group off the graph from source and in the compiled binary alike.
 *   - no module on index.ts's own graph may static-import a listed group
 *     either, or the group is back on every invocation's bill sideways.
 *
 * Adding a group is one entry: its token, its description moved here out of the
 * module, and a `load()` that imports the register function, in place of the
 * `registerXCommand(program)` line index.ts had (`swarm computer`, ct-49521, and
 * `swarm guide`, ct-49544, joined that way). A register function under
 * `computer/` or in `guide.ts` that index.ts also calls directly fails
 * commandGroups.guard.test.ts. ct-49546, ct-49848, ct-49849.
 */

import type { Command } from "commander";
import type { CommandGroup, GroupDeps } from "./commandGroupTypes.js";
export type { CommandGroup, GroupDeps } from "./commandGroupTypes.js";

export const COMMAND_GROUPS: readonly CommandGroup[] = [
  // Live artifacts (liveArtifactCommand.ts): one module, three groups, verbs from the shared specs.
  {
    token: "board",
    description:
      "Read and edit boards: canvases people and agent sessions work on together",
    load: () =>
      import("./liveArtifactCommand.js").then((m) => m.registerBoardCommand),
  },
  {
    token: "sheet",
    description:
      "Read and edit sheets: spreadsheets people and agent sessions work on together",
    load: () =>
      import("./liveArtifactCommand.js").then((m) => m.registerSheetCommand),
  },
  {
    token: "data",
    description:
      "Read and edit dashboards: data views people and agent sessions build together",
    load: () =>
      import("./liveArtifactCommand.js").then((m) => m.registerDataCommand),
  },
  {
    token: "datasync",
    description: `Folders outside your repos that every machine of yours shares, such as a tool's local data

  swarm datasync        the shared folders: where, declared by which repo, how much
  swarm datasync now    sync them now (the daemon does every minute)
  swarm datasync add <dir>   share a folder under $HOME without a repo declaring it

A repo declares one in .swarm/workspace.toml: [host] data = ["~/.local/share/<tool>/<dir>"].`,
    load: () =>
      import("./dataSync/command.js").then((m) => m.registerDataSyncCommand),
  },
  {
    token: "sharing",
    hasOptions: true,
    description:
      "See and change what syncs to codecast and what each team sees of it",
    load: () =>
      import("./sharing/command.js").then((m) => m.registerSharingCommand),
  },
  {
    token: "review",
    description:
      "Collect review notes on files and lines, then hand the batch to a session",
    load: () =>
      import("./reviewCommand.js").then((m) => m.registerReviewCommand),
  },
  {
    token: "workspace",
    aliases: ["ws", "worktree"],
    description: `Manage isolated git worktrees for parallel agent work

  swarm ws acquire fix-auth        create it, or attach to it: prints its path, branch and ports
  cd "$(swarm ws path fix-auth)"   its absolute path
  swarm ws ls                      every tracked workspace
  swarm ws destroy fix-auth        run its teardown and remove the worktree`,
    load: () =>
      import("./workspace/cli.js").then((m) => m.registerWorkspaceCommand),
  },
  {
    token: "land",
    description: `Find the work every worktree and cloud host holds that main does not, release finished trees, and level a checkout onto its upstream`,
    load: () => import("./land/cli.js").then((m) => m.registerLandCommand),
  },
  {
    token: "dev",
    args: ["[service...]"],
    hasOptions: true,
    description: `Start (or reuse) this checkout's dev server on its own port and print the URL`,
    load: () =>
      import("./workspace/devCli.js").then((m) => m.registerDevCommand),
  },
  {
    token: "remote",
    description: `Move sessions to and from cloud hosts, and mirror a cloud session's edits here`,
    load: () => import("./remote/cli.js").then((m) => m.registerRemoteCommand),
    policy: { key: "cloud_hosts_disabled" },
  },
  {
    token: "run",
    args: ["[args...]"],
    description: `Run one command on a cloud host against this checkout and get its output and exit code back, without moving the session

  swarm run -- bun test src/foo.test.ts     snapshot, send, run, stream, copy back outputs
  swarm run --host i-0abc -- swarm check cli
  swarm run wait <id>                       follow a run again after this process died`,
    load: () => import("./run/cli.js").then((m) => m.registerRunCommand),
    policy: { key: "cloud_hosts_disabled" },
  },
  {
    token: "cloud",
    description: `Move this laptop's environment to a cloud machine and report what made it

  swarm cloud                    carry repos, uncommitted work, tools, agent config and logins to
                                your machine on codecast's account, then list what did not make it and why
  swarm cloud --dry-run          what would carry and what would stay, changing nothing
  swarm cloud --host <id>        the same, to a host of your own`,
    load: () => import("./cloud/cli.js").then((m) => m.registerCloudCommand),
  },
  {
    token: "git-credential",
    hidden: true,
    args: ["[operation]"],
    hasOptions: true,
    description: `Git credential helper: a GitHub App installation token for this cloud host`,
    load: () =>
      import("./cloud/gitCredential.js").then(
        (m) => m.registerGitCredentialCommand,
      ),
  },
  {
    token: "flow",
    description:
      "Flows: the team's library (ls, show, run, import, publish, validate), this repository's pipeline, its live flows (show, on, off), and a flow's profile, finders, steps, trials, deploys, judges and moments",
    load: () =>
      Promise.all([
        import("./flowCommand.js"),
        import("./lineCommand.js"),
        import("./flowVersionsCommand.js"),
      ]).then(([f, l, fv]) => (program: Command, deps: GroupDeps) => {
        const flow = f.registerFlowCommands(program, deps.flow);
        l.registerLineSubcommands(flow, deps);
        fv.registerFlowVersionCommands(flow, deps.flow);
      }),
  },
  {
    token: "migrate",
    description: `Move many sessions between this machine and a cloud host at once`,
    load: () =>
      import("./migrate/cli.js").then((m) => m.registerMigrateCommand),
  },
  {
    token: "hosts",
    description: `Remote machines: what runs on them, and what they cost`,
    load: () => import("./hosts/cli.js").then((m) => m.registerHostsCommand),
    policy: { key: "cloud_hosts_disabled", allow: ["ls", "sleep", "rm"] },
  },
  {
    token: "devices",
    aliases: ["machines"],
    description: `Your machines and your team's: who can use them, their versions, settings and keys

  swarm devices                          every machine of yours and every team machine opened to you
  swarm devices show <device>            one machine: version, sharing, settings, keys, repos
  swarm devices share <device> [team]    let a team start sessions on it (they run as you); unshare closes it
  swarm devices reserve <device> <job>   keep it for one job: only work sent by name lands there; unreserve opens it
  swarm devices update <device>|--all    update codecast there now
  swarm devices rm <device>|--stale      clear offline machines from the list
  swarm devices set <device> hooks off   a snippet or machine setting; stable solo|team|off
  swarm devices key <device> set <provider>        a provider key, sealed to that machine
  swarm devices login <device> <provider> [--start] a cloud agent sign-in there
  swarm devices setup <device> browser|computer    agent tool setup there
  swarm devices ssh-host <device> <host> how attach commands reach it

A device is an id prefix or part of its name. Cloud instances themselves: swarm hosts.`,
    load: () =>
      import("./devices/command.js").then((m) => m.registerDevicesCommand),
  },
  {
    token: "publish",
    args: ["[target]", "[args...]"],
    hasOptions: true,
    description: `Publish an HTML/markdown file or a directory bundle to a shareable swarm.littlebird.ai/a/<slug> URL

Re-publishing the same path updates the same URL (version history kept).

Subcommands:
  swarm publish ls                          List your published pages
  swarm publish rm <slug|path>              Unpublish
  swarm publish rollback <slug|path> <n>    Restore version n as a new version
  swarm publish open <slug|path>            Print + open the share URL
  swarm publish versions <slug|path>        Version history (+ rollback/diff hints)
  swarm publish comments <slug|path>        Read viewer comments; --resolve <id> | --resolve-all
  swarm publish viewers <slug|path>         View count + who opened it (email gate)
  swarm publish links <slug|path>           share / manage / edit / source / live URLs
  swarm publish set <slug|path> [flags]     Change gates or title WITHOUT republishing`,
    load: () => import("./publish.js").then((m) => m.registerPublishCommand),
    policy: {
      key: "public_sharing_disabled",
      allow: ["ls", "rm", "comments", "viewers"],
    },
  },
  {
    token: "cap",
    description: `Capabilities across your machines: skills, plugins, MCP servers, hooks`,
    load: () =>
      import("./capabilities/cli.js").then((m) => m.registerCapabilityCommand),
  },
  {
    token: "decide",
    args: ["[question]", "[args...]"],
    hasOptions: true,
    description: `Hand your human one decision: question, options, and the context to choose

The decision appears in their queue and renders as a card in the conversation;
the answer arrives back in this session as a message. Default is blocking:
post it, then end your turn.

Subcommands:
  swarm decide ls [--mine]             This session's decisions, with ids and answers; --mine: every pending decision you hold
  swarm decide ls --answered-since <t> Cards answered on a team's tasks since t, oldest first, with a cursor (--team, -n; no session)
  swarm decide ls --answered-since <t> --calibration   Those cards grouped by their confidence, each band with how often people answered as recommended
  swarm decide edit [id] [flags]       Change the open decision in place; every ask flag applies (question, -o, --context, --report, --doc, --kind, --task, --station, --stack, --category, --option-page, --advisory/--blocking)
  swarm decide cancel [id]             Withdraw the open decision
  swarm decide show <sd>               One decision with its document, ladder and holder
  swarm decide recommend <sd> <n>      A role on the ladder recommends option n and hands the card to its people (--note -)
  swarm decide pass <sd>               A role on the ladder hands the card to its people with no recommendation (--note -)
  swarm decide answer <sd> <n>         Answer: n | "1,3" (multi) | "2>1>3" (rank) | --form k=v (form)
                                      --for-human: from a session, as your human, only at their explicit word
  swarm decide brief                   How a decision is put to a person: the brief every line's decision follows
  swarm decide kit [page.html]         The decision page kit for a --report page: its guide, or that page written as it will be served
  swarm decide kit page.html --serve   That page served over local http for the swarm browser, rebuilt on each load

Ask flags: --task ct-N (default: the bound task) --station s --stack ds-N --category c
  --proposal xp-N   the expectations proposal it settles (an answer opening Apply lands it, Keep closes it)
  --kind single|multi|rank|form --doc file.md|- --spec spec.json --option-body n=file.md
  --option-page n=file.html|slug|url   a page per option (a file publishes like --report); spec: "page" per option

Examples:
  swarm decide "Which schema wins?" -o "Frontmatter wins" -o "Path wins" --context -  <<'EOF'
  The daemon writes note ids from the file path; the web index derives
  them from frontmatter. Renames keep one id and change the other, so
  the same note indexes twice. Either side can be authoritative.
  EOF
  swarm decide "Approve dropping agent_runs_v1?" -o "Approve :: frees the last migration" -o "Hold" \\
    --context "Nothing wrote to it in 40 days. Not recoverable without a backup restore." \\
    --report drop-analysis.html
  swarm decide "Back off or switch keys?" -o "Back off" -o "Switch keys" --advisory --default 1 \\
    --context "429s for 4m. Backing off costs ~20m of throughput."
  swarm decide "Let this cloud host use your Chrome?" \\
    --run "swarm browser extension link --host i-0b91" --on laptop   # a step only they may take: Yes runs it on their laptop
  swarm decide edit --context - <<'EOF'          # new facts: rewrite the open decision's context
  …
  EOF
  swarm decide cancel                           # the question no longer applies`,
    load: () =>
      import("./decideCommand.js").then((m) => m.registerDecideCommand),
  },
  {
    token: "stack",
    args: ["[sub]", "[args...]"],
    hasOptions: true,
    description: `Decision stacks: an ordered set of decisions your human clears in one sitting

  swarm stack create "<title>" [--policy auto-default:24h] [--delegate @handle]
  swarm stack ls [--all]
  swarm stack show ds-N
  swarm stack add ds-N sd-N
  swarm stack remove ds-N sd-N
  swarm stack reorder ds-N sd-a,sd-b      # every member, in the new order
  swarm stack policy ds-N [--auto-default 24h | --no-auto-default] [--delegate @handle] [--due 3h|tomorrow|2026-09-20 | --no-due]
  swarm stack delegate ds-N @handle       # the role answers every open category for the stack's members`,
    load: () => import("./stackCommand.js").then((m) => m.registerStackCommand),
  },
  {
    token: "signal",
    description: `Findings: file what a finder saw; each joins one problem

  swarm signal add --source <finder> --kind <kind> --title "<one line>" [--fingerprint <key>] [--detail -] [--url <url>] [--subject <ref>] [--goal-hint <metric>]
  swarm signal ls [--task ct-N] [--source <finder>]
  swarm signal show sg-N`,
    load: () =>
      import("./signalCommand.js").then((m) => m.registerSignalCommand),
  },
  {
    token: "deploy",
    args: ["[targets...]"],
    hasOptions: true,
    description: `Release: send every deploy target main has moved past, in the order .swarm/deploy.toml declares, and wait until each is live

  swarm deploy                   every release target main moved past, and the push targets it waits on
  swarm deploy cli mobile        just those targets, whatever their policy
  swarm deploy --dry-run         what it would send, wait for and leave alone, and why
  swarm deploy --files "<paths>" only the targets these files touch`,
    load: () =>
      import("./deployCommand.js").then((m) => m.registerDeployCommand),
  },
  {
    token: "line",
    hidden: true,
    description:
      "The older name for swarm flow's working commands: the same subcommands, the same output",
    load: () => import("./lineCommand.js").then((m) => m.registerLineCommand),
  },
  {
    token: "mod",
    aliases: ["mods"],
    description: `Mods: extend codecast with panes, commands and blocks agents can draw, written as one hooks module

  swarm mod new <name>          scaffold one that already works
  swarm mod dev                 push on every save, print its logs
  swarm mod push | publish      one dev push | a numbered version with source
  swarm mod inspect             what it hooks, calls and reads vs what it is granted
  swarm mod ls | logs <name> | versions <name> | pull <name> | rollback <name> <v>
  swarm mod enable | disable | rm <name>

swarm-mod.json declares what a mod adds and touches: permissions, panes,
commands, fences, sidebar, objects (new kinds like bug-14), local (a half the
daemon runs where you approve it) and agents (guidance swarm mod guide prints).
The API, every element and every event are typed in swarm-mod.d.ts in the
mod's folder (swarm mod types rewrites it).`,
    load: () => import("./modCommand.js").then((m) => m.registerModCommand),
  },
  {
    token: "obj",
    aliases: ["objects"],
    description: `Bugs, incidents and the other objects your mods declare (bug-14, inc-3): file them, list them, move them along

  swarm obj kinds                         every kind, its statuses and fields
  swarm obj grant <prefix> [--team t]     let the workspace store that kind
  swarm obj ls <prefix> [--status s] [--all]
  swarm obj create <prefix> "<title>" [--set field=value]... [--body -]
  swarm obj show <id> | set <id> [--status s] [--set field=value] | done <id> | archive <id>

Short ids render as live pills wherever codecast shows prose.`,
    load: () => import("./objCommand.js").then((m) => m.registerObjCommand),
  },
  {
    token: "shortcuts",
    aliases: ["hotkeys"],
    args: ["[query]"],
    hasOptions: true,
    description: `Keyboard shortcuts: see and rebind the person's codecast shortcuts; every open window follows at once

  swarm shortcuts [query] [--changed] [--json]     every action, its chords, * where rebound
  swarm shortcuts find <chord>                     which actions a chord fires
  swarm shortcuts set <action> <chord...>          replace an action's chords
  swarm shortcuts add <action> <chord>             add one, keeping the others
  swarm shortcuts unbind <action> | reset <action> | reset --all

An action is its id (session.next) or words from its name ("next session").
Chords read the way people write them: ctrl+j, cmd+shift+k, alt+enter, ?.
cmd means ⌘ on a Mac and Ctrl elsewhere. A chord another action holds is
refused unless --steal (take it) or --keep-both (yours fires first).`,
    load: () =>
      import("./shortcutsCommand.js").then((m) => m.registerShortcutsCommand),
  },
  {
    token: "goals",
    hasOptions: true,
    description: `Goals: the workspace's active initiatives with their metrics, project charters and principles, as one document

  swarm goals [--brief] [--json] [--project <ref> | --task <ct>] [--team <name|id|personal>]

--brief is the compact shape a prompt reads. Each metric prints with its goal_ref
(in-N:key); a project's goal_ref is its short id. --task reads the brief a problem
is grounded against: its own project's, else its workspace's.`,
    load: () => import("./goalsCommand.js").then((m) => m.registerGoalsCommand),
  },
  {
    token: "env",
    aliases: ["envs"],
    description: `Environments: the worlds a repo declares (.swarm/envs.toml) that predict a goal, by level L0..L5, and the attempts run on them

  swarm env ls | run <key> [--candidate <label>] [--split dev|held] | show <key|ea-N> | link <key> --to L5:<metric> ...
  swarm goal envs <in-N> set L0=<key> L2=<key>`,
    load: () => import("./envCommand.js").then((m) => m.registerEnvCommand),
  },
  {
    token: "climb",
    description: `The climb's stations: hill-climb one goal metric through its environments (the climb flow, swarm flow run climb --task <ct-N>)

  swarm climb gauge|admit|screen|confirm|guard --dir <run_dir/climb>   each exits 0 go on, 3 nothing to promote, 4 spending limit reached
  swarm climb status --dir <dir> [--summary|--json] | refuse <cand-N> -m <why> | experiment --goal <in-N> --metric <key> --lift 0.08`,
    load: () => import("./climbCommand.js").then((m) => m.registerClimbCommand),
  },
  {
    token: "expectations",
    aliases: ["expectation", "expect"],
    description: `Expectations: how a project should behave, each line with its sources, versioned and changed only through proposals

  swarm expectations show [--project <ref>] [--at <version>] [--brief] [--json]
  swarm expectations show <ex-id | xp-N>          one line or proposal; the id names its project
  swarm expectations propose <file|-> [--project <ref>] [--hold]
  swarm expectations apply|drop <xp-N>
  swarm expectations routine [--project <ref>]

--brief is what a judge reads: the active lines with ids under the version a
finding cites. A proposal that only adds lines, each in a person's quoted,
dated words, applies on its own; any other change waits for the project's person.`,
    load: () =>
      import("./expectationsCommand.js").then(
        (m) => m.registerExpectationsCommand,
      ),
  },
  {
    token: "card",
    description: `The change card: one change and its proof, the page a person answers Ship, Revise or Drop on

  swarm card build --task ct-N [--eval-result eval-result.json] [--proof proof.json]
    [--wrong -] [--change -] [--recommend ship|revise|drop --why -] [--out card.json] [--publish] [--json]

Assembles the card from the task (problem, goal, verify, review, PR), the eval result, the
branch diff and the run cost; validates it and names every field that is missing or wrong;
writes card.json and card.html. --publish attaches the page to the task as evidence.`,
    load: () => import("./cardCommand.js").then((m) => m.registerCardCommand),
  },
  {
    token: "image",
    args: ["<target...>"],
    hasOptions: true,
    description: `Upload images (files or URLs) or video files and print stable links that render inline in messages: images as pictures, videos in the swarm player`,
    load: () => import("./imageCommand.js").then((m) => m.registerImageCommand),
  },
  {
    token: "state",
    args: ["[args...]"],
    hasOptions: true,
    description: `Pin the current state of this thread: the standing answer to "where does this stand?"

The text renders pinned above the composer in the dashboard and on the inbox
card, so the human sees the situation the moment they open the session instead
of reading back through it. First line: what this session is working on, plain
and unlabeled. You own it: rewrite it whenever the answer changes, and clear it
when it stops being true. The dashboard shows how many messages have passed
since you wrote it, so a stale state is visible as stale.

Subcommands:
  swarm state                     Print the pinned state of this session
  swarm state "<text>"            Pin (or replace) the state
  swarm state clear               Remove it
  swarm state show <session>      Print another session's state

--status is your answer to WHO ACTS NEXT, and it decides where the session
files in the inbox when your turn ends:
  working   still moving (default)
  blocked   a human must act to unblock you            → Needs You
  done      delivered; nothing stalled, review at leisure → Done
  dormant   a machine wakes you; name the wake in the text → Dormant
done and dormant cover exactly the turn that declares them: after the next
wake, declare again or the session returns to Needs You.

A goal the session keeps working toward across turns is swarm loop, set by
the person with /goal in the composer; the state only says where things stand.

Examples:
  swarm state --status dormant "Waiting on CI run 8841; tr-42 re-checks at 3pm"
  swarm state --status blocked - <<'EOF'
  Migration to wake signatures waits on a prod key
  Done: rewrite · tests green
  You: add the key to the repo secrets
  Next: the last check, once the key is in
  EOF
  swarm state --status done "Shipped: all four fixes verified in the browser"
  swarm state clear               # the state no longer holds`,
    load: () => import("./stateCommand.js").then((m) => m.registerStateCommand),
  },
  {
    token: "loop",
    description: `Keep this session working toward a goal until a review says it is met

After every turn a review reads the goal and what the turn's tools showed
(command output, test results, file contents; never what the agent says about
it) and answers: met, continue with the next step, blocked on the person, or
paused. Continue sends the next step into the session; met and blocked stop
the loop and pin the outcome (blocked files the session under Needs You).
It stops on its own at 50 rounds, 3 rounds without progress, or 30 minutes
with nothing happening. The composer's /goal and the goal bar above it write
the same goal. (swarm goal is the company's goals; this is one session's.)

  swarm loop set "Make bun test packages/billing pass"
  swarm loop show                 # state, round, the review's last finding
  swarm loop pause | resume | clear

set and resume start unattended turns, so they run only in a person's
terminal. An agent asks the person to set the goal (/goal in the composer);
show, pause and clear work from an agent's shell.`,
    load: () => import("./loopCommand.js").then((m) => m.registerLoopCommand),
  },
  {
    token: "say",
    args: ["[text...]"],
    description: `Tell the person reading this thread something: the reply they see

In a role's or the workspace agent's thread the person sees only what you say
this way and their own messages; everything else you write is working notes.
Say each thing once, whole: what you found, what you did and where it went,
what you need from them. Markdown renders, so a table, a link, a page URL
alone on a line or a cast-canvas block reads as it would anywhere.

Examples:
  swarm say "Shipped the fix. CI is green on main."
  swarm say - <<'EOF'
  The funnel this week:
  | Stage | Now |
  |---|---|
  | Introductions | 24 |
  EOF`,
    load: () => import("./sayCommand.js").then((m) => m.registerSayCommand),
  },
  {
    token: "integrations",
    aliases: ["integration"],
    description: `Connect Slack, GitHub, Linear, Gmail and Notion; sync issues into tasks`,
    load: () =>
      import("./integrations.js").then((m) => m.registerIntegrationsCommand),
  },
  {
    token: "pr",
    description: `Pull requests: their state, their checks, their reviews, and the session shepherding each one

A pull request reference is a number (123), an owner and name with a number
(owner/repo#123), a GitHub or codecast URL, or nothing at all. Nothing means
the PR this session is bound to, and failing that the PR for the branch you
are standing on.

Subcommands:
  swarm pr ls                     Open pull requests, newest change first
  swarm pr create -t "title"      Open one with gh (-b body, --draft, --base)
  swarm pr show [ref]             Everything known about one
  swarm pr events [ref]           Its timeline
  swarm pr watch [ref]            Live state changes, one line each
  swarm pr shepherd on|off|status Bind a session to a PR until it merges
  swarm pr open [ref]             Its codecast page
  swarm pr comment [ref] "text"   Comment on GitHub from here
  swarm pr threads [ref]          Its review threads, open ones first
  swarm pr resolve <thread> [ref] Settle a thread (unresolve reopens it)
  swarm pr notes [ref]            The line notes held for your review
  swarm pr review [ref] --approve Approve, request changes, or just comment
  swarm pr merge [ref]            Merge it (--squash by default; --admin bypasses protection)
  swarm pr auto-merge [ref]       Merge once checks pass (--off to cancel)
  swarm pr update-branch [ref]    Merge the base branch into it
  swarm pr close [ref]            Close it without merging

A review with line notes is one batch: hold each note, then send them with
the verdict. --request-changes and --comment need a body.

  swarm pr comment 123 --hold --file src/x.ts --line 42 "this leaks"
  swarm pr review 123 --request-changes -b "two problems, notes inline"`,
    load: () => import("./prCommand.js").then((m) => m.registerPrCommand),
  },
  {
    token: "ship",
    description: `Ship: land a change the project's way, or record that a surface deployed

Subcommands:
  swarm ship run --task ct-42            Ship a task's change: checks, PR, shepherd (same as the web's Ship)
  swarm ship run --session <id>          Ship a session's diff
  swarm ship run --pr 123                Ship a pull request; this one merges once green
  swarm ship run --task ct-42 --dry-run  Print what Ship would do, start nothing
  swarm ship checkout --dry-run          Plan shipping everything uncommitted in this shared checkout, by session
  swarm ship checkout --plan             Ship that plan: commit, replay onto upstream, level, check, deploy, push
  swarm ship mark --surface backend      Mark HEAD of this checkout as deployed
  swarm ship mark --surface web --sha <sha> --version 1.2.3`,
    load: () => import("./shipCommand.js").then((m) => m.registerShipCommand),
  },
  {
    token: "sources",
    description: `Sources: the feeds of errors, jobs, checks and metrics from a running product

  swarm sources ls
  swarm sources add sdk|http <name>        Prints its ingest key and records it in codecast.json
  swarm sources add sentry <name> --org <slug> [--projects a,b]
  swarm sources add posthog <name> [--project-id <id>]
  swarm sources add app <name> --base-url <url>   The product's connector (swarm connector), no secret
  swarm sources show|pause|resume|rm|test <source>
  swarm sources set <source> --moment-storage host|codecast   Change one setting, keep the rest
  swarm sources set <source> --moment-retention 30d|keep     How long codecast keeps moment bodies
  swarm sources set <source> --judge-on api|subscription     Where its judges make model calls
  swarm sources key rotate <source>

add and key rotate record the source in the checkout's codecast.json (--write
<path>, --no-write), which the product commits and reads instead of env vars.
An app source is called with codecast's signature, so it needs no secret.
Sentry and PostHog read through the workspace's connection, which holds the
host and token: swarm integrations connect <provider>`,
    load: () =>
      import("./sourcesCommand.js").then((m) => m.registerSourcesCommand),
  },
  {
    token: "events",
    description: `Events: what a running product reported, grouped, with the transitions that wake triggers

  swarm events ls [--source s] [--since 2h] [-w]     Transitions: new, regressed, spike, check failed...
  swarm events groups [--status open] [--kind error]
  swarm events show eg-N
  swarm events resolve eg-N [--in <release>]
  swarm events ignore eg-N`,
    load: () =>
      import("./eventsCommand.js").then((m) => m.registerEventsCommand),
  },
  {
    token: "timeline",
    description:
      "A workspace's work as major events, oldest first: tasks opened and closed, changes landed",
    hasOptions: true,
    load: () =>
      import("./timelineCommand.js").then((m) => m.registerTimelineCommand),
  },
  {
    token: "typed",
    description:
      "When you typed messages into codecast sessions, on every machine and workspace: time, session and length, no text",
    hasOptions: true,
    load: () => import("./typedCommand.js").then((m) => m.registerTypedCommand),
  },
  {
    token: "replay",
    description: `Replays: what a person did before something broke, as text, as frames of the page and as a repro

  swarm replay ls [--source s] [--group eg-N]
  swarm replay show rp-N [--at 1:23]
  swarm replay snap rp-N@1:23 | rp-N@1:00-2:30 [--every 10s]
  swarm replay repro rp-N [--base-url https://app] [--out file]
  swarm replay import --source <posthog|sentry> [--since 30d|all] [--status|--stop]`,
    load: () =>
      import("./replayCommand.js").then((m) => m.registerReplayCommand),
  },
  {
    token: "metrics",
    description: `Metrics: watched numbers that alert when they cross a line, and HogQL passthrough

  swarm sources ls                                    the source names --source takes
  swarm metrics ls
  swarm metrics add <name> --source <source> --hogql "<q>" --above|--below <n> [--every 1h]
  swarm metrics show|rm mw-N
  swarm metrics backfill [mw-N] [--source <source>]   fill a chart with past values now
  swarm metrics query "<hogql>" --source <source>

--source is a posthog or app source's name as swarm sources ls prints it, not the provider.`,
    load: () =>
      import("./metricsCommand.js").then((m) => m.registerMetricsCommand),
  },
  {
    token: "connector",
    description: `App connector: read and act through the readers and actions your product declares

  swarm connector ls | readers|actions|calls|refresh <source>
  swarm connector read <source> <reader> [--arg k=v] [--args -]
  swarm connector do <source> <action> [--arg k=v] [--yes] [--idempotency-key k]
  swarm connector grant|revoke <source> <action>   (a person grants in the browser; this prints where)`,
    load: () =>
      import("./connectorCommand.js").then((m) => m.registerConnectorCommand),
  },
  {
    token: "mcp",
    description: `External MCP servers through the codecast broker. Workers never hold their tokens; write calls wait for a person to approve

  swarm mcp broker tools [--team <name>] [--json]   each active connection's tools (* needs approval)
  swarm mcp broker serve [--team <name>]            the stdio MCP server agents launch
  swarm mcp broker config                           the worker MCP config: the broker, no credentials`,
    load: () =>
      import("./mcp/broker-command.js").then((m) => m.registerMcpCommand),
  },
  {
    token: "vault",
    aliases: ["secrets"],
    args: ["[args...]"],
    description: `The team's keys, logins, files and saved sign-ins, for agents. Values never go in argv, chat or your own output

  swarm vault [ls --stale]                     every secret, open requests first (--json)
  swarm vault run stripe-test -- npm test      the command gets STRIPE_TEST (or the vars swarm vault show names)
  swarm vault run -- npm test                  every var this repo's [vault] in .swarm/workspace.toml maps
  swarm vault run --env-file .env.vault -- …   an env file's vault://<name> values filled in
  swarm vault run --env-file <(echo STRIPE_KEY=vault://stripe-test) -- npm test   a var name of your choosing
  swarm vault get stripe-test                  the raw value on stdout, for a pipe or < <(…), never $(…)
  eval "$(swarm vault env stripe-test)"        export lines
  swarm vault otp github-bot                   a login's current 2FA code
  swarm vault request stripe-test --why "…"    ask a person; a message arrives when it is filled
  swarm vault add|rotate|fill <name>           store a value from a hidden prompt, stdin, --file or --from-env
  swarm vault save-signin vercel.com           save the agent browser's sign-in; swarm browser open loads it
  swarm vault show|rm <name>                   details and recent use; delete
  swarm vault restore <name> [number]          list, or put back, a value rotate replaced in the last 7 days
  swarm vault ask-first <name> on              each session's first read waits on a person's approval

Exit 3 from get, run, env or otp: an Ask first secret waits on a person. Nothing was read; stderr names the decision.
Missing a credential? Request it, never ask for it in chat. Prefer run over get.
Local markdown folders moved to swarm files.`,
    load: () =>
      import("./secrets/command.js").then((m) => m.registerVaultCommand),
  },
  {
    token: "switch",
    hasOptions: true,
    description: `Change the agent or model on this session without forking

Stays on the same conversation. A divider lands in the thread
("now using Codex"). A provider switch replaces this process.

Examples:
  swarm switch --agent codex
  swarm switch --model opus
  swarm switch --agent claude --model sonnet
  swarm switch --agent codex --fork     # optional: a new session instead`,
    load: () =>
      import("./switchCommand.js").then((m) => m.registerSwitchCommand),
  },
  {
    token: "browser",
    aliases: ["br"],
    hasOptions: true,
    description: `Drive a real Chrome: snapshot pages, click, type, screenshot, read console`,
    load: () =>
      import("./browser/cli.js").then((m) => m.registerBrowserCommand),
    policy: { key: "browser_control_disabled" },
  },
  {
    token: "preview",
    args: ["<url>"],
    hasOptions: true,
    description: `Offer a page to your human as a pane beside this session (alias of swarm browser pane)`,
    load: () =>
      import("./browser/paneOffer.js").then((m) => m.registerPreviewCommand),
    policy: { key: "browser_control_disabled" },
  },
  {
    token: "app",
    hasOptions: true,
    description: `Drive and verify the codecast app itself: doctor, goto, sweep, wait-settle, as-user`,
    load: () => import("./app/cli.js").then((m) => m.registerAppCommand),
  },
  {
    token: "computer",
    description: `Drive a native app (macOS, or Linux on X11) through its accessibility tree (swarm browser is still the tool for web pages)`,
    load: () =>
      import("./computer/cli.js").then(
        (m) => (program: Command) => m.registerComputerCommand(program),
      ),
    policy: { key: "computer_control_disabled" },
  },
  {
    token: "sim",
    aliases: ["simulator"],
    description: `iOS simulators from this machine's pool, on a laptop or a cloud Mac: acquire, boot, install, launch, screenshot, tap, type, swipe`,
    load: () => import("./sim/cli.js").then((m) => m.registerSimCommand),
  },
  {
    token: "agent",
    aliases: ["agents"],
    hasOptions: false,
    description: `Agent definitions and chains: named roles every launch surface runs as

A definition binds a client, a model, an effort, a tool policy and a
system prompt under one name. \`swarm exec --as reviewer\`, \`swarm spawn --as
reviewer\`, \`swarm trigger add --as reviewer\` and a workflow node's
\`definition=reviewer\` all resolve it. Definitions are workspace rows,
edited here or in Settings > Agent Library, and travel as markdown files
with frontmatter (the pi and Claude Code agents/*.md shape).

A chain runs definitions in order; each step's output feeds the next.

Examples:
  swarm agent ls                              # definitions and chains
  swarm agent show reviewer                   # the markdown form
  swarm agent create reviewer --agent codex --model gpt-5.5 --effort high \\
    --tools Read,Grep,Bash --safe -d "Reviews a diff" - <<'EOF'
  You are a senior reviewer. ...
  EOF
  swarm agent import ~/.claude/agents/*.md    # bring existing roles in
  swarm agent export reviewer > reviewer.md
  swarm agent rm reviewer
  swarm agent chain create implement --step scout:"Find code for: {task}" \\
    --step planner:"Plan: {task}\\n{previous}" --step worker:"Do it: {previous}"
  swarm agent run implement "add retries to the sync loop"   # = swarm exec --chain`,
    load: () => import("./agentCommand.js").then((m) => m.registerAgentCommand),
  },
  {
    token: "exec",
    args: ["[prompt...]"],
    hasOptions: true,
    description: `Run a prompt on any agent harness, print the result, and exit

Print mode for every harness we launch. It is the scripting analog of \`claude -p\`.
Unified flags (agent, model, effort, permission, output format, resume) map
onto that client's native headless form. The process is the session: stdout
is the result, the exit code is the agent's, and there is no inbox card.

Not \`swarm spawn\` (starts a session in your inbox and returns immediately).
Not \`swarm ask\` (searches conversation history).
Not \`swarm claude\` (raw pass-through to the Claude binary).

Examples:
  swarm exec "summarize this repo"
  swarm exec --agent grok --model grok-4.6 --effort high "review the diff"
  git diff | swarm exec --agent claude --model sonnet "write a commit message"
  swarm exec --output-format json --max-turns 4 "list the public API"
  swarm exec --resume abc123 "continue from there"
  swarm exec --dry-run --agent codex "what would run"
  swarm exec - <<'EOF'
  Multi-line prompt, exact newlines preserved.
  EOF`,
    load: () => import("./execCommand.js").then((m) => m.registerExecCommand),
  },
  {
    token: "guide",
    args: ["[topic]"],
    hasOptions: true,
    description: `Print a capability guide from this binary (the one that will run the commands)

Same text \`swarm install\` writes into CLAUDE.md, headed by this cast's version
and daemon build id — so a guide can never describe a different binary than
the one in your $PATH.

Examples:
  swarm guide --list          Every topic, one line each
  swarm guide browser         The full Browser guide
  swarm guide tasks --json    Machine-readable {topic, version, build_id, body}`,
    load: () => import("./guide.js").then((m) => m.registerGuideCommand),
  },
];

const BY_TOKEN = new Map<string, CommandGroup>();
for (const group of COMMAND_GROUPS) {
  BY_TOKEN.set(group.token, group);
  for (const alias of group.aliases ?? []) BY_TOKEN.set(alias, group);
}

/** The group a first token names, by token or by alias. */
export function groupForToken(
  token: string | undefined,
): CommandGroup | undefined {
  return token === undefined ? undefined : BY_TOKEN.get(token);
}

/** One group's spec, for the group module reading its own description back. */
export function commandGroup(token: string): CommandGroup {
  const group = BY_TOKEN.get(token);
  if (!group) throw new Error(`no command group named "${token}"`);
  return group;
}
