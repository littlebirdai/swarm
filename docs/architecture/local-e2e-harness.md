# Local end-to-end harness

The local end-to-end harness runs the core Swarm path on one machine with no cloud deployment, no real agent account, and no API keys.

## What it starts

`tests/e2e-local/local-stack.ts` checks safety guards before spawning anything, then starts an isolated stack:

1. Pre-spawn safety check: refuses to start if `CONVEX_SELF_HOSTED_URL`, `CONVEX_SELF_HOSTED_ADMIN_KEY`, `CONVEX_DEPLOY_KEY`, or a non-anonymous `CONVEX_DEPLOYMENT` is present in the caller environment or in `.env` / `.env.local` under `apps/server`.
2. A local anonymous Convex backend in `apps/server` using an ephemeral env file inside the run's temporary directory (`--env-file`), reading its allocated loopback ports from the local deployment config so `.env.local` in `apps/server` is never touched.
3. Ephemeral auth environment variables on that local backend: freshly generated RSA-2048 `JWT_PRIVATE_KEY` and `JWKS`, plus `SITE_URL=http://127.0.0.1:3200`.
4. A fresh user account created through the `auth:signIn` password sign-up flow and a device-bound API token from `apiTokens:createToken`.
5. An isolated daemon process (`bun apps/cli/src/index.ts _daemon`) with its own `HOME`, `CODECAST_DIR`, `CLAUDE_CONFIG_DIR`, `FAKE_CLAUDE_DIR`, `FAKE_CODEX_DIR`, and `TMUX_TMPDIR`. `sweepOrphanDaemons` only targets daemons sharing the same config directory, and `sweepStaleTmuxServers` skips when `TMUX_TMPDIR` or a non-default `CODECAST_DIR` is set.
6. `PATH` shims that point `claude` at `apps/cli/src/test-helpers/fake-owned-claude.ts` and `codex app-server` at `tests/codex-driver-parity/fake-app-server.ts`.

Signal (`SIGINT`, `SIGTERM`) and `exit` handlers are registered before startup. On stop, error, or signal, the harness kills any fake Claude PID, stops the daemon and local Convex process groups, removes the local Convex state directory under `apps/server`, and deletes the temporary directory.

## How to run the test suite

Normal workspace test runs (`bun run test`) do not start this harness. Run it explicitly from `tests/e2e-local`:

```bash
cd tests/e2e-local && bun run test:e2e-local
```

Run the fast deployment-safety unit tests without starting servers:

```bash
bun test tests/e2e-local/safety-guards.test.ts
```

You can also run the interactive stack script to keep the local backend and daemon running until `Ctrl+C`:

```bash
cd tests/e2e-local && bun run stack
```

## Covered journeys

`tests/e2e-local/core-journeys.e2e.ts` uses the real `ConvexHttpClient` against the local backend:

- Machine comes online (`devices:listDevices`).
- Starting an owned Claude session (`users:startSession`) enrolls it on the fenced path and its transcript arrives (`conversationMessages:getAllMessages`).
- Sending a message (`pendingMessages:sendMessageV2`) delivers it once, and resending with the same `client_id` deduplicates.
- Prompt answer reaches the agent (`permissions:answerPrompt`, marked `test.failing` until the daemon polls `/edge/v1/commands.next`).
- Escape interrupts a turn (`sessionRestart:sendEscapeToSession` + `interrupt` control request logged by `fake-owned-claude.ts`, marked `test.failing` until `session-input` calls `ProviderOwnedSession.interrupt()`).
- Stopping a session (`sessionRestart:killSession`) exits the fake Claude PID and does not respawn it (marked `test.failing` until `executionWorkFor` excludes killed and completed rows).
