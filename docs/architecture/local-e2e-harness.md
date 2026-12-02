# Local end-to-end harness

The local end-to-end harness runs the core Swarm path on one machine with no cloud deployment, no real agent account, and no API keys.

## What it starts

`tests/e2e-local/local-stack.ts` does the safety checks first. Then it starts an isolated stack:

1. **Safety check.** The harness does not start if the caller environment or the `.env` or `.env.local` file in `apps/server` sets `CONVEX_SELF_HOSTED_URL`, `CONVEX_SELF_HOSTED_ADMIN_KEY`, `CONVEX_DEPLOY_KEY`, or a `CONVEX_DEPLOYMENT` that is not anonymous.
2. **Local backend.** A local anonymous Convex backend runs in `apps/server`. Its env file is in the temporary directory of the run (`--env-file`). The harness reads the loopback ports from the local deployment config.
3. **Server files.** The harness keeps a copy of the `.env.local` file in `apps/server`. It also moves the existing local Convex state (`.convex/local` in `apps/server`) into the temporary directory. When the harness stops, it puts both back.
4. **Auth keys.** The local backend gets a new RSA-2048 `JWT_PRIVATE_KEY` and `JWKS` for each run, and `SITE_URL=http://127.0.0.1:3200`.
5. **Account.** The harness signs up a new user with `auth:signIn` and makes a device API token with `apiTokens:createToken`.
6. **Isolated daemon.** The daemon (`bun apps/cli/src/index.ts _daemon`) has its own `HOME`, `CODECAST_DIR`, `CLAUDE_CONFIG_DIR`, `FAKE_CLAUDE_DIR`, `FAKE_CODEX_DIR` and `TMUX_TMPDIR`. `tests/e2e-local/isolated-daemon-env.ts` removes host values such as `TMUX`, `TMUX_PANE`, the `XDG_*` directories, `CODEX_HOME`, provider API keys, and all `CODECAST_*`, `CLAUDE_*` and `CC_*` values. It sets `CONVEX_URL`, `CONVEX_SITE_URL` and `CODECAST_LOCAL_ONLY=1`.
7. **Local-only mode.** With `CODECAST_LOCAL_ONLY=1`, the daemon does not scan the process table for Claude processes that it did not start, and it does not sweep stale tmux servers. `sweepOrphanDaemons` stops only daemons that use the same config directory.
8. **Fake login.** The isolated home has a fake Claude login at `$HOME/.claude/.credentials.json`. The daemon gets `CC_ACCOUNTS_FORCE_FILE=1`, so it reads this file and does not read the macOS keychain.
9. **Fake agents.** `PATH` shims point `claude` at `apps/cli/src/test-helpers/fake-owned-claude.ts` and `codex app-server` at `tests/codex-driver-parity/fake-app-server.ts`.

The stack is ready when the daemon offers owned Claude sessions. The harness reads the `execution_daemon_boots` table of the local backend with `convex data` until the isolated device has the `claude` agent in the `owned` state. Each read stops after 10 seconds. If the daemon or the local backend stops during the wait, the harness stops at once and shows the end of their logs.

The harness sets the `SIGINT`, `SIGTERM` and `exit` handlers before it starts. On stop, error or signal, it stops the fake Claude process, the daemon and the local backend. Then it puts back the server files and deletes the temporary directory. Each cleanup step runs also when an earlier step fails.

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
- A prompt answer reaches the agent (`permissions:getPendingPermissions`, then `approvalDecisions:answer` with the card's `prompt_digest`, and the `control_response` logged by `fake-owned-claude.ts`).
- Escape interrupts a turn (`sessionRestart:sendEscapeToSession` and the `interrupt` control request logged by `fake-owned-claude.ts`).
- Stopping a session (`sessionRestart:killSession`) exits the fake Claude process and does not start it again.
