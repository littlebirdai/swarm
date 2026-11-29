# Notification kinds

Swarm has three notification kinds only: `done`, `needs_you`, and `failed`.

Every notification keeps the target fields (`conversation_id`, `entity_type`, `entity_id`, `chat_message_id`, `link`, `actor_user_id`, `actor_name`, `message`) so a person can read why it fired and open the thing it is about in one step.

## The three kinds

| Kind        | Meaning                                                                                 |
| ----------- | --------------------------------------------------------------------------------------- |
| `done`      | An agent finished work for you.                                                         |
| `needs_you` | You must act: a prompt, a decision, a review request, or a mention that asks something. |
| `failed`    | A run, a check, or a delivery failed.                                                   |

## Notification settings

Web and phone notification settings offer only the three kinds (`done`, `needs_you`, `failed`) alongside delivery controls (push master toggle, OS permission, away presence, Lock Screen Live Activity, email digest, and muted teammates).

## Mapping from former types

| Former type                 | New kind              | Why                                                                                                                          |
| --------------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `session_idle`              | `done` or `needs_you` | Settled turns map to `done`. Sessions blocked on a question, permission prompt, or `needs_input` verdict map to `needs_you`. |
| `change_shipped`            | `done`                | The flow finished and landed the change for you.                                                                             |
| `permission_request`        | `needs_you`           | A tool prompt, send request, guest message, or Vault secret request waits on your approval.                                  |
| `decision_waiting`          | `needs_you`           | One or more decision cards wait in your queue.                                                                               |
| `card_waiting`              | `needs_you`           | A flow change card waits for your answer.                                                                                    |
| `decision_passed`           | `needs_you`           | A teammate passed a decision to you to answer.                                                                               |
| `decision_escalated`        | `needs_you`           | A decision escalated to you to resolve.                                                                                      |
| `decision_assigned`         | `needs_you`           | Decisions in your areas were routed to you to answer.                                                                        |
| `task_completed`            | `needs_you`           | Trigger runs only notify when `needs_attention` is true and ask you to review and decide the next step.                      |
| `task_assigned`             | `needs_you`           | A task was handed to you to work on or review.                                                                               |
| `task_unblocked`            | `needs_you`           | An assigned task with no owning session unblocked for you to pick up.                                                        |
| `session_assigned`          | `needs_you`           | A teammate assigned a session to you (`notifySessionAssigned`) or took over execution (`notifySessionExecutionTaken`).       |
| `mention`                   | `needs_you`           | Someone mentioned you or asked to edit a doc (`askToEdit`). Editor-grant notices are deleted.                                |
| `comment_reply`             | `needs_you`           | Someone replied to your comment in a review or thread.                                                                       |
| `conversation_comment`      | `needs_you`           | Someone `@mentioned` you or replied to your comment on a session or commit; unmentioned comments stay quiet.                 |
| `task_commented`            | `needs_you`           | Someone `@mentioned` you or a run sent a direct `to_owner` note; unmentioned comments on tasks you follow stay quiet.        |
| `doc_commented`             | `needs_you`           | Someone `@mentioned` you or replied to your comment on a doc; unmentioned comments stay quiet.                               |
| `artifact_commented`        | `needs_you`           | Someone `@mentioned` you or replied to your comment on a published page; unmentioned comments stay quiet.                    |
| `decision_comment`          | `needs_you`           | Someone `@mentioned` you or replied to your comment on a decision; unmentioned comments stay quiet.                          |
| `chat_mention`              | `needs_you`           | Someone `@mentioned` you directly in chat (addressed push).                                                                  |
| `chat_dm`                   | `needs_you`           | Someone sent you a direct message (addressed push).                                                                          |
| `chat_reply`                | `needs_you`           | Someone replied to your thread in chat (`root.user_id`); plain bystander replies stay quiet.                                 |
| `team_join_request`         | `needs_you`           | A person asked to join your team and an admin must approve or decline.                                                       |
| `session_error`             | `failed`              | A session hit an error, auth block, or usage limit.                                                                          |
| `task_failed`               | `failed`              | A trigger run failed terminally.                                                                                             |
| `cause_reopened`            | `failed`              | A watched fix failed verification and reopened.                                                                              |
| `deploy_dropped_work`       | `failed`              | A deploy or dev push dropped your uncommitted work.                                                                          |
| `metric_alert`              | `failed`              | A watched metric or dashboard check crossed its alert line. Recovery notices are deleted.                                    |
| `role_moved`                | `failed` or deleted   | Emits `failed` when a standing session could not fail over off a quiet host. Automatic moves that succeeded are deleted.     |
| `team_invite`               | deleted               | Dead type with no server writers.                                                                                            |
| `doc_updated`               | deleted               | Dead type with no server writers.                                                                                            |
| `plan_status_changed`       | deleted               | Dead type with no server writers.                                                                                            |
| `plan_task_completed`       | deleted               | Dead type with no server writers.                                                                                            |
| `team_session_start`        | deleted               | Informational broadcast that a teammate started coding; does not ask you to act.                                             |
| `device_shared`             | deleted               | Informational notice that a machine was shared.                                                                              |
| `weekly_card`               | deleted               | Weekly stats card; fits none of the three kinds.                                                                             |
| `passkey_changed`           | `needs_you`           | Account security notice (`needs_you` notification plus security email alert on both add and remove).                         |
| `team_join_approved`        | deleted               | Informational confirmation after joining a team.                                                                             |
| `task_status_changed`       | deleted               | Task board and Threads carry status moves.                                                                                   |
| `chat_added`                | deleted               | Informational notice when added to a channel.                                                                                |
| `chat_post`                 | deleted               | Ordinary channel chatter; unread state lives on the channel rail.                                                            |
| `chat_here`                 | deleted               | Channel-wide `@here` broadcast; only direct messages, `@mentions`, and replies to your own comment/thread notify.            |
| `daemon_overloaded`         | `failed`              | Daemon main loop freeze alert (with re-alert interval).                                                                      |
| `machine_overloaded`        | `failed`              | Host machine sustained overload alert (with re-alert interval).                                                              |
| `goal_stall`                | deleted               | Daily role goal reminder; does not fit the three kinds.                                                                      |
| `decision_answered_for_you` | `done`                | A teammate answered or dismissed a decision that had been asked of you.                                                      |
| `sessions_need_input`       | deleted               | Hourly digest fold-up row that opened `/inbox` instead of a single session.                                                  |
