# Local end-to-end harness

The local end-to-end harness runs the core Swarm path on one machine with no cloud deployment, no real agent account, and no API keys.

## What it starts

`tests/e2e-local/local-stack.ts` starts an isolated stack:

1. A local anonymous Convex backend in `apps/server` (`CONVEX_AGENT_MODE=anonymous bunx convex dev --typecheck=disable --codegen=disable`). It refuses any non-anonymous or non-loopback `CONVEX_URL`.
2. Ephemeral auth environment variables on that local backend: freshly generated RSA-2048 `JWT_PRIVATE_KEY` and `JWKS`, plus `SITE_URL=http://127.0.0.1:3200`.
3. A fresh user account created through the `auth:signIn` password sign-up flow and a device-bound API token from `apiTokens:createToken`.
4. An isolated daemon process (`bun apps/cli/src/index.ts _daemon`) with its own `HOME`, `CODECAST_DIR`, `CLAUDE_CONFIG_DIR`, `FAKE_CLAUDE_DIR`, `FAKE_CODEX_DIR`, and `TMUX_TMPDIR`. When `CODECAST_DIR` is set, `sweepOrphanDaemons` skips the host-wide process scan so the test daemon does not touch other daemons on the machine.
5. `PATH` shims that point `claude` at `apps/cli/src/test-helpers/fake-owned-claude.ts` and `codex app-server` at `tests/codex-driver-parity/fake-app-server.ts`.

When the suite or script exits, it stops the daemon and local Convex process groups, deletes the temporary directory, and restores or removes the `.env.local` file in `apps/server`.

## How to run the test suite

Normal workspace test runs (`bun run test`) do not start this harness. Run it explicitly from `tests/e2e-local`:

```bash
cd tests/e2e-local && bun run test:e2e-local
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
- Escape interrupts a turn (`sessionRestart:sendEscapeToSession`, marked `test.failing` until `session-input` calls `ProviderOwnedSession.interrupt()`).
- Stopping a session (`sessionRestart:killSession`) does not respawn it (marked `test.failing` until `executionWorkFor` excludes killed and completed rows).
