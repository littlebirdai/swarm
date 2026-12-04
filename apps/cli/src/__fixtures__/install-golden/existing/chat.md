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

STALE REFERENCES BODY — the shared section that ten of the eleven snippets
refresh as a side effect of installing. The one that does not (`visual`) leaves
this text exactly as it stands.
<!-- /swarm-references -->

## Deploy notes

The last user section. It follows the codecast blocks, so anything that cuts a
block by "everything to end of file" destroys this paragraph.

## Team chat

`swarm chat` is the team's shared channels and direct messages: where the humans talk, and where your posts get seen. Use a channel when the team should see something, a direct message when one person must read or act, and `swarm send` for one session.

```bash
swarm chat channels                                         # the team's channels, with unread counts
swarm teams members                                         # the team's people and their @handles
swarm chat dm @handle "<text>"                              # message a person directly (@a,@b for a group)
swarm chat read --channel <#name|@handle|id> [--since 2h]
swarm chat send --channel <#name|id> [--thread <root_id>] "<text>"
swarm chat search "<query>"
```

Post facts other people need (a decision, a release, a blocker): one line per event, in a thread rather than a new root, never an acknowledgment. An agent gets 30 lines and 5 threads a day per channel (a DM: since a person wrote), and routine narration trains people to mute the channel. Mentions use @handles: `@<role handle>` wakes that role's standing session and `@<session short id>` delivers the line into that session, so mention them only when you need them to act. Edits and reactions wake nobody: to reach someone you missed, post a new line. If you are the workspace's agent answering a wake, `swarm guide chat` covers `swarm chat reply` and `swarm anchor say`.
<!-- cast @VERSION@ -->
<!-- /swarm-chat -->
