# Local execution boundaries

This document gives two rules that keep an agent from acting as the daemon or from changing a prompt after a person sees it.

## Daemon git does not run repository hooks

An agent runs as the same operating system user as the daemon. Thus, an agent can write `.git/hooks/*` in a worktree, or set `core.hooksPath` in the repository configuration. If the daemon then runs `git` in that worktree, git runs the hook as the daemon.

Every git command that the daemon runs in or on a worktree gets its arguments from `daemonGitArgs` in `apps/cli/src/daemon-git.ts`. This function puts `-c core.hooksPath=/dev/null` before the subcommand. A `-c` value on the command line overrides the repository configuration, so git finds no hooks. A shell command that the daemon runs (for example a pipeline or a script for a remote host) starts git with `DAEMON_GIT_SHELL` from the same module.

The modules that obey this rule are in `apps/cli/src/daemon-git.guard.test.ts`. The guard fails when one of these modules starts `git` without the helper, in any exec or spawn form, in a string with any quote, or in a shell pipeline. When you add a module that runs git in a worktree for the daemon, add it to that list.

`apps/cli/src/daemon-git.test.ts` plants executable hooks in a real temporary repository. For each daemon path, the test shows that plain `git` runs the hooks and that the daemon path runs none.

Hooks that a person starts are outside this rule:

- A command that a person types, such as `git commit` in a terminal, runs the repository hooks as usual.
- Workspace setup hooks that a person configures for Swarm (`skipHooks` in `apps/cli/src/workspace/lifecycle.ts`) are not git hooks. This rule does not change them.

A worktree that the daemon creates does not run the repository `post-checkout` hook. If a repository needs setup in a new worktree, use the workspace setup hooks.

## A prompt answer binds to the prompt that the person saw

A fenced prompt is an approval card in `pending_permissions` with a `fenced_prompt_id`. The prompt digest is a SHA-256 digest of the canonical JSON of the rendered prompt: the prompt ID, the turn, the kind, the summary, the questions and options with their labels, the tool name, the tool call, the command preview, each aspect with its permission, patterns and "always" rules, and the intent, removals and subagent type that the permission card shows. `promptDigest` in `packages/edge-contract/src/prompts.ts` makes the digest. `approvalCardPromptDigest` in `apps/server/convex/lib/approval-card-digest.rules.ts` makes the payload from a card.

The digest moves through the prompt lifecycle as follows:

1. `permissions.getPendingPermissions` sends `prompt_digest` with each card.
2. The client sends the digest of the card that it shows with each answer (`submitApprovalAnswer` in `packages/client-store/src/approval-card-actions.ts`).
3. `approvalDecisions.answer` calculates the digest of the card again. If the digests are different, it refuses the answer with the code `PROMPT_CHANGED`, and the card stays open.
4. The accepted answer row in `edge_prompt_answers` keeps the digest.
5. Before the edge route (`nextPromptAnswer` in `apps/server/convex/lib/edge/prompt-answers.route.ts`) sends an answer to the daemon, it calculates the digest of the open card again. If the digests are different, the route closes the answer row and does not send it.

`apps/server/convex/prompt-digest-binding.test.ts` changes each part of the payload after the person sees the card, and shows that the server refuses each answer.
