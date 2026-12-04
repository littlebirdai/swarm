---
name: swarm-eod
description: Close the working day so nothing is lost and tomorrow starts cold without cost. Checks every live session for an honest pinned state, writes handoffs for work that will pause, arms follow ups that should run overnight, tidies the inbox, and leaves a short digest. Use at the end of a working day or before a long pause.
argument-hint: "[post]"
---

Tomorrow's first ten minutes are spent reconstructing today unless today
writes itself down before it ends.

## Sessions

```bash
swarm sessions                      # every live session, grouped by who acts next
swarm sessions --state working      # still running: leave them, note what they are on
```

For each session of yours that will pause: `swarm state show <id>`; if the
pin is missing, stale, or says working when nothing is moving, write a real
one (`swarm state --status <blocked|done|dormant>`) and, for work that took
more than an hour, a handoff doc (`/swarm-handoff`). Stash the finished
ones (`swarm stash <id>`) so the inbox opens clean; kill only what is truly
done (`swarm kill <id>`), and say which.

## Work items

Bound tasks still in progress: a progress comment with where they stand.
Tasks done today but not closed: close them with what was verified. Anything
blocked: the blocker named on the task.

## Overnight

Arm what should run while nobody watches, with a fresh session per run:

```bash
swarm trigger add "<self contained brief>" --in 8h --spawn
swarm trigger add "<what to check when CI finishes>" --on pr_checks_green --pr <n>
```

## Local state

`git status -sb` and `git stash list` for uncommitted or stashed work; name
it in the handoff so it is not mistaken for another session's tomorrow. Dev
servers and panes left running: list them with the attach command.

## Digest

Five lines at most: done, in progress, blocked, decided, first thing
tomorrow. With `post`, `swarm chat send` it to the team channel; otherwise it
is the reply.
