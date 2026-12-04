# Getting Started with Swarm Development

## What You're Setting Up

A CLI daemon watches the history files coding agents write (Claude Code, Codex, Cursor, Gemini, OpenCode, pi, Grok, Muse Spark) and syncs them to a Convex backend. The web, desktop and mobile apps read from Convex live, and messages sent from them travel back through the daemon into the agent's terminal.

![Local development: dev.sh runs Vite and the gated Convex pusher, cast start runs the daemon, and both talk to the Convex deployment named in apps/server/.env.local](diagrams/dev-setup.svg)

| Package                  | What it does                                                                |
| ------------------------ | --------------------------------------------------------------------------- |
| `apps/cli`               | `swarm` CLI and daemon: watches sessions, syncs to Convex, injects messages |
| `apps/server`            | Backend: schema, queries, mutations, auth, HTTP routes                      |
| `apps/web`               | React + Vite web app                                                        |
| `packages/*`             | Workspace libraries for contracts, rendering, and utilities                 |
| `apps/desktop`           | Desktop app (Electron wrapper around the web app)                           |
| `apps/mobile`            | iOS app (Expo / React Native)                                               |
| `apps/browser-extension` | Chrome extension behind `swarm browser`                                     |
| `apps/vscode-extension`  | VS Code / Cursor extension for `swarm blame`                                |
| `apps/evals`             | Prompt evals against frozen moments (`./evals`)                             |

---

## 1. Prerequisites

```bash
# Bun (package manager + runtime)
curl -fsSL https://bun.sh/install | bash

# Node.js 20+ (required by Convex CLI)
brew install node
```

## 2. Clone and Install

```bash
git clone git@github.com:littlebirdai/swarm.git
cd swarm
bun install
```

## 3. Create Environment Files

Run these commands from the repo root. Each package also has a `.env.example` listing every variable it reads. No repo-root `.env.local` is needed; if a Convex CLI run leaves one with `CONVEX_DEPLOYMENT=anonymous`, `dev.sh` and `deploy.sh` both work around it.

### `apps/server/.env.local`

```bash
cat > apps/server/.env.local << 'EOF'
CONVEX_SELF_HOSTED_URL=https://convex.swarm.littlebird.ai
CONVEX_SELF_HOSTED_ADMIN_KEY=<production admin key: ask the team lead>
CONVEX_URL=https://convex.swarm.littlebird.ai
CONVEX_SITE_URL=https://convex.swarm.littlebird.ai
EOF
```

> **The admin key is a production deploy key.** With it in this file, `./dev.sh` pushes every Convex change you save straight to production through the gated pusher (step 5). Without it, the web app still runs against production data and the pusher just can't push, so leave it out until you mean to ship backend changes. To experiment without touching prod, point these values at your own deployment (see [Self-Hosting](SELF-HOSTING.md)) and set `CONVEX_FRESHNESS_REMOTE` to the remote that deployment ships from.
>
> The pusher and `deploy.sh` refuse a tree behind `origin`'s `main` (`scripts/convex-base-remote.sh` names the remote). A tree behind `main` deletes every newer function from production when it pushes.

### `apps/web/.env.local`

```bash
cat > apps/web/.env.local << 'EOF'
VITE_CONVEX_URL=https://convex.swarm.littlebird.ai
VITE_SENTRY_DSN=<get-from-team-lead>
VITE_POSTHOG_KEY=<get-from-team-lead>
VITE_POSTHOG_HOST=https://us.i.posthog.com
PORT=3000
EOF
```

### `apps/cli/.env.local`

```bash
cat > apps/cli/.env.local << 'EOF'
CONVEX_URL=https://convex.swarm.littlebird.ai
CODE_CHAT_SYNC_WEB_URL=https://swarm.littlebird.ai
EOF
```

### Optional: `apps/mobile/.env.local`

Only if working on the iOS app:

```bash
cat > apps/mobile/.env.local << 'EOF'
EXPO_PUBLIC_CONVEX_URL=https://convex.swarm.littlebird.ai
EXPO_PUBLIC_POSTHOG_KEY=<get-from-team-lead>
EXPO_PUBLIC_POSTHOG_HOST=https://us.i.posthog.com
EOF
```

### Optional: desktop app against your local web

The desktop app reads no `.env` file. Pass the origin on the command line; `bun run dev` in `apps/desktop` already does (`SWARM_URL=https://local.swarm.littlebird.ai electron .`). The desktop app's origin must be https, and the proxy from step 4 serves http only until you add TLS: follow the comment in `nginx.dev.conf.example` (a mkcert certificate and a 443 server block). Use one scheme consistently, because http and https are different localStorage origins.

A from-source run (`electron .`) also opens a Chrome DevTools Protocol port on `127.0.0.1:9333` so `swarm app` and the perf harness can drive it. Set `SWARM_CDP_PORT` to move it, or to open one on a packaged build.

## 4. Set Up Local Domains

```bash
sudo ./setup-hosts.sh
```

Install nginx first (`brew install nginx`); the script does not. It adds `local.swarm.littlebird.ai` (and `local.1.swarm.littlebird.ai` to `local.3.swarm.littlebird.ai`) to `/etc/hosts`, copies `nginx.dev.conf.example` to `nginx.dev.conf` if you have none, and installs a launchd service that runs nginx with it. Skip this if you're fine using `http://localhost:3200`.

## 5. Start Everything

```bash
./dev.sh
```

This starts Vite on port 3200 and the Convex pusher (`apps/server/scripts/gated-push.ts`), with a watchdog that restarts either if it crashes. The pusher waits for 3 seconds of quiet in `apps/server/convex/`, runs the whole-program typecheck, then pushes once. It refuses to start while the tree is behind `origin`'s main (step 3), because a push from a stale tree deletes newer functions from the deployment; `dev.sh` prints the pull instruction and starts the pusher once you pull. Open **http://local.swarm.littlebird.ai** (https once you have added the TLS block from `nginx.dev.conf.example`) or `http://localhost:3200`.

`Ctrl+C` to stop. Run `./dev.sh` again to restart; it cleans up its own leftovers.

### Multi-instance

```bash
./dev.sh 0    # port 3200 → local.swarm.littlebird.ai
./dev.sh 1    # port 3201 → local.1.swarm.littlebird.ai
./dev.sh 2    # port 3202 → local.2.swarm.littlebird.ai
```

### Running packages separately

```bash
cd apps/web && bun run dev       # Vite dev server (HMR) on vite's default port
cd apps/cli && bun run dev       # the cast CLI from source (pass a command, e.g. `bun run dev status`)
```

Leave the Convex pusher to `dev.sh`, which checks the tree is fresh before starting it. To ship Convex changes without `dev.sh`, run `apps/server/deploy.sh`; never a raw `npx convex deploy` or `convex dev`.

## 6. Convex Application Env Vars

The `.env.local` file from step 3 handles deployment credentials. The application env vars below are already set on the production Convex deployment. You only need to run these when setting up a new instance; [Self-Hosting](SELF-HOSTING.md) lists every variable:

```bash
cd apps/server
npx convex env set SITE_URL "https://swarm.littlebird.ai"
npx convex env set RESEND_API_KEY "<get-from-team-lead>"
npx convex env set ANTHROPIC_API_KEY "<get-from-team-lead>"
npx convex env set AUTH_GITHUB_ID "<get-from-team-lead>"
npx convex env set AUTH_GITHUB_SECRET "<get-from-team-lead>"
npx convex env set AUTH_APPLE_ID "ai.littlebird.swarm.web"
npx convex env set AUTH_APPLE_SECRET "<get-from-team-lead>"
npx convex env set GITHUB_APP_ID "<get-from-team-lead>"
npx convex env set GITHUB_APP_PRIVATE_KEY "<get-from-team-lead>"
npx convex env set GITHUB_APP_WEBHOOK_SECRET "<get-from-team-lead>"
npx convex env set GITHUB_APP_SLUG "swarm-sh"
npx convex env set GITHUB_APP_CLIENT_ID "<get-from-team-lead>"
npx convex env set GITHUB_APP_CLIENT_SECRET "<get-from-team-lead>"
npx convex env set GITHUB_WEBHOOK_SECRET "<get-from-team-lead>"
```

The Convex dashboard for the self-hosted instance runs on the Convex host: `ssh -N -L 6791:127.0.0.1:6791 pg-union`, then open `http://localhost:6791`.

(`npx convex dashboard` does not work with self-hosted Convex.)

## 7. CLI Setup

The quickest route is the released binary (`curl -fsSL swarm.littlebird.ai/install | sh`). To work on the daemon, run it from your checkout instead; the README's "Run the daemon from source" section has the steps. To build a binary yourself:

```bash
cd apps/cli
bun run build:binary               # produces ./swarm
cp swarm ~/.local/bin/swarm
ln -sf ~/.local/bin/swarm ~/.local/bin/cast

swarm config convex_url https://convex.swarm.littlebird.ai   # only for a backend other than swarm.littlebird.ai's
swarm config web_url https://swarm.littlebird.ai
swarm auth                           # authenticate via browser
swarm start                          # start the daemon
swarm setup                          # start it on login (launchd, systemd, or Task Scheduler under WSL)
```

The CLI config lives at `~/.swarm/config.json`:

```json
{
  "web_url": "https://swarm.littlebird.ai",
  "convex_url": "https://convex.swarm.littlebird.ai",
  "auth_token": "set-by-cast-auth"
}
```

## 8. Testing

### Unit and integration tests

Every package runs `bun test`. Run the test file you changed (`bun test <file>`) rather than a whole suite; whole-suite runs are the load a busy machine cannot absorb. CI (`.github/workflows/ci.yml`) runs typecheck, lint and the convex, web, cli, shared, platform, mobile and electron suites, plus the cli messaging e2e against a real tmux, on every pull request and every push to `main`.

### End-to-end proof

`swarm doctor` proves the sync loop live: transcript to server, server to daemon to tmux inject, echo back. Exit code 0 means the whole loop works.

### Driving the app itself: `swarm app`

`swarm app` drives the running web or desktop app the way a user does, on top of `swarm browser`. `swarm browser` knows pages; `swarm app` knows swarm: which surface is which, what "signed in" and "settled" mean, which build is loaded, and how to become a known account for a run. Every verb attaches to the page over the Chrome DevTools Protocol and reads the app's own handles (`window.__SWARM_BUILD`, `__syncActivity`, `__syncReplication`, `__navLog`, and `__inboxStore`), so nothing scrapes the DOM for state.

```bash
swarm app doctor                     # origin, build, account, daemon owner, sync role, settled; exit 1 if not drivable
swarm app surfaces                   # the surfaces goto accepts and sweep walks
swarm app goto tasks                 # a surface by name; confirms where the app landed
swarm app goto jx7abcd               # a conversation by short id
swarm app wait-settle                # catch-up quiet, outbox empty
swarm app sweep --json               # every surface: rendered, no crash, no errors, no redirect
swarm app as-user demo@example.com   # sign the page in as a named account (--restore puts yours back)
swarm app shot                       # screenshot into the conversation
swarm app --desktop doctor           # the same against the desktop app
```

The loop is doctor, goto, wait-settle, then prove with `swarm browser` (snapshot, get text, shot) or `eval`.

The target is this session's tab, in whichever browser `swarm browser` would use: your own Chrome through the extension by default, even before pairing. A missing or disconnected extension reports a recovery step; it never starts the separate agent Chrome. Ordinary commands do not accept `--clone`, and old session selections cannot change the default. Separate Chrome is available only through the advanced browser command, for work the human explicitly authorizes. The origin is local dev when vite answers on port 3200 and production otherwise (`--origin <url>` or `CAST_APP_ORIGIN` overrides). `--desktop` drives the desktop app over its debugging port instead: a from-source run opens `127.0.0.1:9333`, a packaged build only with `SWARM_CDP_PORT` set. Any Electron app can own that port (the mail app takes 9333 when it starts first), so doctor refuses a port whose pages are not swarm; run swarm with `SWARM_CDP_PORT=<free port>` and pass the same variable to `swarm app`.

Install [Swarm for Chrome](https://chromewebstore.google.com/detail/swarm/odfpgkdaibmjhhnbndgbjlhdbciciifd), then run `swarm browser extension setup` in a terminal on that same computer and click **Pair** in Chrome. `swarm browser extension status` confirms the connection. Chrome keeps the store extension up to date. See the [browser guide](https://swarm.littlebird.ai/documentation/browser) for other Chrome profiles and migrating from an unpacked copy.

`swarm browser status` and `tabs` inspect without creating tabs. Page actions require an existing page; `open <url>` creates that URL directly in a background tab, with no blank setup tab.

`goto` and `sweep` navigate in-app (pushState, the way a click routes) so surfaces switch in milliseconds and the store stays warm. The tab shell re-asserts its own URL when the destination is outside it (the settings pages, for one), so a bounced navigation falls back to a full document load; `--reload` forces that for every step. On local dev a full load is a vite transform pass and can take 30 seconds or more.

`as-user` mints a real token pair through `apps/server/run.sh verification:mintSession` (admin key, so only from the swarm checkout), parks every app window on a blank page, swaps the pair into localStorage and reloads. Parking matters: any live document on the origin holds an auth client that rotates a fresh refresh token the moment it sees it, and the reloaded page then boots signed out. The identity that was there is saved on the page; `as-user --restore` puts it back. It never changes the signed-in account in your own Chrome; use `--desktop` for an authorized account change in the desktop app. The user must own this machine's daemon for daemon-backed surfaces (terminal, vault, device commands) to read as online; doctor says when they do not.

The surface list lives in `@swarm/entities/appSurfaces`. A test in `routes.manifest.test.ts` fails when a param-free signed-in route is missing from it, or when it names a route the router no longer serves.

### Convex test scripts

Some test scripts hit the Convex API directly. Get a token from `swarm auth` or the Convex dashboard:

```bash
CONVEX_API_TOKEN=your-token bun apps/server/test-pending-messages.ts
```

### Typecheck

```bash
swarm check                          # every program listed in .swarm/check.toml
swarm check web                      # one program
```

`swarm check` keeps one `tsc --watch` per program and answers in seconds after the first pass. Don't run `tsc --noEmit` yourself: each fresh run rebuilds the whole program, and many at once push the machine into swap.

---

## Runtime Flags

`swarm status` shows the daemon's WebSocket state separately from a live backend check:
network interfaces, DNS resolution time, an authenticated API request, and its round-trip
latency (including server processing). Requests taking at least one second are marked slow.
DNS and API checks run concurrently with a three-second deadline and no retries. Failed
checks distinguish authentication rejection, server errors, timeouts, and connection failures.
Saved daemon state older than two minutes is shown as unknown.

Use `swarm status --no-network` for local diagnostics without live probes, or
`swarm status --json` for machine-readable output. Neither mode prints the saved auth token.
`swarm doctor` runs the fuller sync self-test.

These aren't in `.env` files; set them in your shell when needed:

```bash
# Debugging
DEBUG=1 cast start                  # verbose daemon logs
DEBUG_CLI=1 cast status             # verbose CLI command output
ASK_DEBUG=1 cast ask "query"        # debug AI search

# Pause sync
SWARM_PAUSED=1 cast start        # start daemon but don't sync
# CODE_CHAT_SYNC_PAUSED=1           # legacy name, same effect

# Override working directory
SWARM_CWD=/path/to/project cast start

# Bind session to task/plan
SWARM_TASK_ID=ct-xxx cast start
SWARM_PLAN_ID=pl-xxx cast start

# Disable colored output
NO_COLOR=1 cast status
```

For parallel work in isolated worktrees, `swarm ws acquire <name>` is the better tool: it copies env files and allocates ports from `.swarm/workspace.toml`.

These are set automatically by coding agents (don't set manually):

```bash
CLAUDE_CODE_SESSION_ID=...          # set by Claude Code
CODEX_SESSION_ID=...                # set by Codex CLI
SWARM_RESTART=1                  # set when daemon auto-restarts
```

The daemon also reads these OS-level vars (you don't set them):

```bash
HOME                                # ~/.swarm, ~/.claude, etc.
PATH                                # enriched with /opt/homebrew/bin for spawned processes
APPDATA                             # Windows: Cursor config path
XPC_SERVICE_NAME                    # macOS: detects if running as launchd service
TMUX / TMUX_PANE                    # tmux session/pane detection
```

---

## CLI Binary Distribution

Releases are cut from CI (next section). The laptop path, `apps/cli/scripts/deploy.sh`, is only needed to publish the npm package and Homebrew tap mirrors. It reads R2 credentials from `apps/cli/.env.deploy`:

```bash
AWS_ACCESS_KEY_ID=<s3-access-key>
AWS_SECRET_ACCESS_KEY=<s3-secret-key>
R2_ENDPOINT=https://<account>.r2.cloudflarestorage.com
```

Then `cd apps/cli && ./scripts/deploy.sh`.

### Cut a release from CI (no local certificate)

The macOS binaries are signed with the Developer ID certificate
(`Developer ID Application: Ashot Petrosian (WRG9THCK9Q)`). The certificate and
its passphrase live in two repo secrets, `MACOS_SIGN_CERT_P12` and
`MACOS_SIGN_CERT_PASSPHRASE`, so releases do not need the certificate in a
personal keychain. To cut a release:

```bash
gh workflow run cut-cli-release.yml -R littlebirdai/swarm
```

The workflow builds all five binaries on a macOS runner, signs the two darwin
binaries, uploads the staging objects to R2, and dispatches "Finalize
pre-uploaded CLI release". Finalize validates everything, publishes the
immutable R2 objects and `latest.json`, commits the version bump, tags, and
creates the GitHub release. Pass `-f dry_run=true` to build and sign without
publishing anything.

The CI path does not publish the npm package or the Homebrew tap. Those are
non-fatal mirrors that `deploy.sh` publishes from a laptop. To rotate the
certificate: export a fresh `.p12` from Keychain Access and replace both
secrets.

---

## Convex Auto-Set Vars

These appear in code but are set by the Convex runtime or Railway infrastructure, not by you:

```bash
CONVEX_SITE_URL        # auth.config.ts: auth provider domain, set by Convex
CONVEX_CLOUD_ORIGIN    # Railway env var on convex-backend service
CONVEX_CLOUD_URL       # alias for CONVEX_CLOUD_ORIGIN
```

---

## Scripts

| Script                       | What it does                                                                                                                                     |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `./dev.sh`                   | Start Vite and the gated Convex pusher, with a watchdog                                                                                          |
| `./dev.sh N`                 | Multi-instance (port 3200+N)                                                                                                                     |
| `sudo ./setup-hosts.sh`      | Add local domains to `/etc/hosts` and run nginx (already installed) as a launchd service                                                         |
| `apps/server/deploy.sh`      | The only way to deploy Convex: refuses a tree behind `origin`'s main                                                                             |
| `./scripts/deploy-all.sh`    | Full release in order: Convex, push (Railway builds web), CLI cut in CI, mobile OTA, desktop when `apps/desktop` changed, then waits for Railway |
| `scripts/vendor-platform.sh` | Refresh the `platform/packages/` mirror of `~/src/platform` (`--check` reports drift)                                                            |

## Troubleshooting

**`dev.sh` says hostname not in `/etc/hosts`.** Run `sudo ./setup-hosts.sh`.

**Convex functions not updating.** Check the `dev.sh` log. The pusher refuses a tree behind `origin`'s main (pull with `git pull --rebase origin main`) and skips a push while the typecheck fails, so a save that lands during a failing pass can be skipped. `apps/server/deploy.sh` pushes explicitly.

**Port already in use.** `dev.sh` cleans up after itself, so run it again. Or: `lsof -ti :3200 | xargs kill`.

**CLI can't connect.** Check `~/.swarm/config.json`, try `curl https://convex.swarm.littlebird.ai`, re-auth with `swarm auth`.

**Auth callback fails.** `SITE_URL` on the Convex deployment must match your web app URL exactly (with protocol, no trailing slash).

**`npx convex dashboard` doesn't work.** Use the dashboard on the Convex host: `ssh -N -L 6791:127.0.0.1:6791 pg-union` then open `http://localhost:6791` directly. Self-hosted Convex doesn't support the CLI dashboard command.
