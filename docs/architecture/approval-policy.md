# Approval policy and prompt classification

Swarm uses one approval policy model across teams, users, devices, and execution bindings.

## Policy levels

A policy sets one of four levels for each action type (`read`, `edit`, `bash`, `webfetch`, `mcp`, a lowercased tool name, or `*` as the fallback):

- `agent_decides`: the agent's own rules and saved project rules decide whether to ask.
- `always_ask`: each action opens a permission prompt.
- `always_allow`: the action runs with no prompt unless a denylist rule matches.
- `never`: the server refuses the action.

The pure policy model lives in `packages/policy/src/approval-policy.ts`.

## Precedence

1. **Denylist wins over allowlist.** Any matching `deny` rule in the owner's saved rules, the owner's policy, or the team's policy refuses the call. This holds even when an `allow` rule matches or the policy level is `always_allow`.
2. **Machine owner wins over team policy.** When a team sets a policy for an action type and the machine owner sets a policy on the session's device (`devices.approval_policy`), the machine owner's level wins.
3. **Team enforcement vs user setting.** Each entry in a team policy (`teams.approval_policy`) has `enforcement: "team"` or `enforcement: "user"`:
   - `team`: enforced for the team when the machine owner has not overridden that action type on the device.
   - `user`: the user's own setting (`users.approval_policy`) applies. If the user has no setting for that action type, the team's level acts as the default.
4. **System default.** If no layer sets a level, the effective level is `agent_decides`.

## Settlement order

`apps/server/convex/lib/permissionRules.ts` and `apps/server/convex/permissionRules.ts` evaluate a tool call in this order:

1. Evaluate all matching rules with `evaluatePermission` in `packages/policy/src/permissionRules.ts`. If any `deny` rule matches, return `deny`.
2. Resolve the effective level in `apps/server/convex/lib/approval-policy.rules.ts`.
3. If the level is `never`, return `deny`.
4. If the level is `always_ask`, return `deny` for an unattended session and `ask` otherwise.
5. If the level is `always_allow`, return `allow`.
6. If the level is `agent_decides`, return `allow` when saved rules allow the call, `deny` for an unattended session, and `ask` otherwise.

## Execution bindings

`apps/server/convex/schema/session-delivery.tables.ts` stores `isolation.policy_level` using the same four canonical levels (`agent_decides`, `always_ask`, `always_allow`, `never`). Provider drivers translate the canonical level at the provider boundary (for example, `toCodexApprovalPolicy` maps canonical levels to Codex app-server values, and `never` forces a read-only sandbox and declines every approval request).

## Prompt classification and permanent rules

The server classifies every `prompt.opened` event in `apps/server/convex/lib/edge/runEvents.ts` using `classifyPrompt` in `packages/edge-contract/src/prompts.ts`:

- **Routine**: only a verified `question` prompt from the provider with a non-blank summary, a non-opaque request, and no secret questions. The baton holder (or the owner when nobody holds the baton) can answer a routine question.
- **Escalation**: every permission prompt, including a read inside the workspace, and any prompt the server cannot classify (such as a bare `prompt.opened` without a summary). Only the session owner can answer an escalation.

Only the session owner can save a permanent rule. `apps/server/convex/lib/edge/prompt-answers.route.ts` and `apps/server/convex/lib/edge/prompt-authority.rules.ts` refuse `remember: true` and any permanent option (`allow_always` or `reject_always`) from a baton holder or any non-owner. `apps/server/convex/permissions.ts` enforces the same owner-only rule on unfenced permission answers.

## Settings API

`apps/server/convex/approvalPolicy.ts` exposes the read and write API for team, user, and device approval policies:

- `getTeamPolicy` and `setTeamPolicy` (team admins write; team members read).
- `getUserPolicy` and `setUserPolicy` (the signed-in user reads and writes).
- `getDevicePolicy` and `setDevicePolicy` (the machine owner reads and writes).
- `resolveForConversation` (resolves the effective level and source for one conversation and action type).
