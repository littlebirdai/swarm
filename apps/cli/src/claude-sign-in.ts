import { isRemoteDevice, deviceLabel } from "./remote/device.js";
import {
  readProfileIndex,
  probeSecureStorageSupport,
  deleteProfileStoreAsync,
  ensureProfileStoreAsync,
  activeProfileName,
  absorbProfileStore,
  readProfileSecretCredentialsAsync,
  readActiveCredentialAsync,
  credentialIsFresher,
  writeActiveCredential,
  profileStoreDir,
  readProfileStoreCredentialsAsync,
  credentialHealth,
  adoptProfileStoreCredential,
  activeAccountSummary,
  resnapshotIfActiveFresher,
} from "./ccAccounts.js";
import { launchBinary } from "./launchCommand.js";
import * as path from "path";
import { execFileAsync as _execFileAsync, whichBin, spawn } from "./proc.js";
import { agentSpawnPath } from "./agentSpawnPath.js";
import { liveClaudeProfiles, liveClaudeSessions } from "./ccLiveGate.js";
import { shellEscapeForSh } from "./supervision.js";
import * as fs from "fs";
import { submitApprovalCode } from "./mintFlowControl.js";
import { TMUX_SIZE_ARGS } from "./terminal/daemon-bridge.js";
import type {
  CloudAgentLoginCommand,
  CloudAgentDeviceCode,
} from "./cloudAgents/index.js";
import {
  deviceCodePrompt,
  codePasteSignInUrl,
} from "@codecast/provider-keys/oauthCodePaste";
import { log } from "./daemon-log.js";
import { pushCredentialToRemoteHosts } from "./remote-credential-push.js";
import type { SyncService } from "./syncService.js";
import { defaultConfigDir } from "./config/configDir.js";

type TmuxExecOptions = {
  timeout?: number;
  killSignal?: string;
  env?: Record<string, string | undefined>;
};

export type ClaudeAccountFlowHost = {
  syncService: () => SyncService | null;
  sendHeartbeat: () => Promise<void>;
  tmuxExec: (
    args: string[],
    opts?: TmuxExecOptions,
  ) => Promise<{ stdout: string; stderr: string }>;
  tmuxExecSync: (args: string[], opts?: TmuxExecOptions) => string;
  killTmuxSessionAndTree: (
    tmuxSession: string,
    reason?: string,
  ) => Promise<void>;
  reconcileLiveClaudeGate: () => Promise<void>;
};

let boundHost: ClaudeAccountFlowHost | null = null;

export function bindClaudeAccountFlows(host: ClaudeAccountFlowHost): void {
  boundHost = host;
}

export function accountFlowHost(): ClaudeAccountFlowHost {
  if (!boundHost)
    throw new Error("claude account flows used before the daemon bound them");
  return boundHost;
}

const CONFIG_DIR = defaultConfigDir();

// Per-profile credential stores: every saved login can carry sessions of its
// own, with no browser involved (ccAccounts.ts, "Per-profile credential
// stores"). Runs on every beat and stays offline: a store is filled from the
// snapshot codecast already keeps. The one-time probe guards against a Claude
// Code that ignores CLAUDE_SECURESTORAGE_CONFIG_DIR: a pinned session would
// land on the keychain login in silence, so no launch file exists until the
// installed binary has proved it honors the variable. A saved login the
// endpoint refused (login_expired_at) is not repaired here; it is shown in
// Settings with a sign-in button, and that click is the only time a browser
// opens (signInProfile below).

let secureStorageSupport: { bin: string; supported: boolean } | null = null;
let profileStoresInFlight = false;
let lastStoreReport = "";
// The binary whose probe last came back inconclusive, so the retry every beat
// stays silent after the first report.
let lastUnknownProbeBin = "";

export async function ensureProfileStores(reason: string): Promise<void> {
  if (isRemoteDevice() || profileStoresInFlight) return;
  profileStoresInFlight = true;
  try {
    const profiles = Object.keys(readProfileIndex().profiles);
    if (!profiles.length) return;
    const bin = launchBinary("claude", { warn: log });
    const resolved = path.isAbsolute(bin)
      ? bin
      : await _execFileAsync("which", [bin], {
          encoding: "utf-8",
          timeout: 5000,
        }).then(
          (r) => r.stdout.trim() || bin,
          () => bin,
        );
    if (!secureStorageSupport || secureStorageSupport.bin !== resolved) {
      const verdict = await probeSecureStorageSupport(resolved, {
        env: { ...process.env, PATH: agentSpawnPath() },
      });
      // A probe that could not answer leaves every store exactly as it is and
      // asks again next beat. Treating it as a negative deletes the credential
      // a person just signed in for, which is what happened on 2026-09-17.
      if (verdict === "unknown") {
        if (lastUnknownProbeBin !== resolved) {
          lastUnknownProbeBin = resolved;
          log(
            `[CC-STORE] ${resolved} did not answer the credential-store probe — leaving saved logins alone and asking again next beat`,
          );
        }
        return;
      }
      lastUnknownProbeBin = "";
      secureStorageSupport = {
        bin: resolved,
        supported: verdict === "supported",
      };
      log(
        verdict === "supported"
          ? `[CC-STORE] ${resolved} honors per-session credential stores`
          : `[CC-STORE] ${resolved} ignores CLAUDE_SECURESTORAGE_CONFIG_DIR — sessions cannot be pinned to saved logins until Claude Code is updated`,
      );
    }
    if (!secureStorageSupport.supported) {
      const dropped: string[] = [];
      for (const name of profiles)
        if (await deleteProfileStoreAsync(name)) dropped.push(name);
      // Deleting a store throws away a browser sign-in. Say so: the silence
      // here is what hid the poisoned probe for a day.
      if (dropped.length)
        log(
          `[CC-STORE] dropped the credential store for ${dropped.join(", ")} — this Claude Code cannot use them`,
        );
      return;
    }
    const provisioned: string[] = [];
    const needsSignIn: string[] = [];
    for (const name of profiles) {
      const state = await ensureProfileStoreAsync(name);
      if (state === "provisioned") provisioned.push(name);
      else if (state !== "ready") needsSignIn.push(name);
    }
    if (provisioned.length) {
      log(
        `[CC-STORE] provisioned launch credentials for ${provisioned.join(", ")} (${reason})`,
      );
      accountFlowHost()
        .sendHeartbeat()
        .catch(() => {});
    }
    const report = needsSignIn.join(",");
    if (report !== lastStoreReport) {
      lastStoreReport = report;
      if (report)
        log(
          `[CC-STORE] saved logins that need a person to sign in again: ${needsSignIn.join(", ")}`,
        );
    }
  } catch (err) {
    log(
      `[CC-STORE] provisioning failed (${reason}): ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    profileStoresInFlight = false;
  }
}

/** Fold what live sessions rotated in their stores back into the snapshots,
 *  and hand the active profile's fresher pair to the keychain when a session
 *  pinned to it (launched while it was dormant) rotated the grant there. */
export async function absorbProfileStores(): Promise<void> {
  const active = activeProfileName();
  for (const name of liveClaudeProfiles()) {
    if (await absorbProfileStore(name))
      log(`[CC-STORE] absorbed the pair a live session rotated for "${name}"`);
  }
  if (!active) return;
  const activeHeld = liveClaudeSessions().some((s) => s.account === active);
  if (!activeHeld) return;
  if (await absorbProfileStore(active)) {
    const [snapshot, keychain] = await Promise.all([
      readProfileSecretCredentialsAsync(active),
      readActiveCredentialAsync(),
    ]);
    if (snapshot && credentialIsFresher(snapshot, keychain)) {
      writeActiveCredential(snapshot);
      log(
        `[CC-STORE] keychain updated from the pair a session pinned to "${active}" rotated`,
      );
      pushCredentialToRemoteHosts("token_refresh").catch(() => {});
    }
  }
}

// Browser sign-in flow (start_login): the web banner's "Sign in as <email>"
// CTA. `claude auth login` is a first-class CLI subcommand that opens the
// machine's browser on the OAuth page (pre-filled via --email) and writes the
// fresh credential to the keychain on completion — so the flow needs no TUI
// injection at all. It runs in a utility tmux pane (the CLI wants a TTY, and
// a stuck flow stays attachable), and the watcher below decides the outcome
// from the credential store itself: a CHANGED, healthy blob is the one signal
// that cannot lie. Outcome goes back through completeLoginFlow, which flips
// the device row's cc_login_flow (the web's reactive state channel) and, on
// confirmed, kicks the auth-blocked revive server-side.

const LOGIN_FLOW_TMUX = "cc-login-flow";
const LOGIN_FLOW_TIMEOUT_MS = 5 * 60 * 1000;
const LOGIN_FLOW_POLL_MS = 2000;
let loginFlowActive = false;
// Bumped by every launch; a watcher whose generation fell behind was
// superseded by a forced relaunch and must exit silently — its pane is gone
// (the relaunch killed it) and any outcome it reported would clobber the
// fresh flow's pending stamp.
let loginFlowGeneration = 0;

// The last meaningful line of the dying pane — the CLI's own error is the most
// honest "why" we can report ("Login cancelled", a network error, …).
/** True once `claude auth login` has said it signed in. */
export function loginPaneSucceeded(pane: string): boolean {
  return /login successful/i.test(pane);
}

export function summarizeLoginPaneTail(pane: string): string | null {
  const lines = pane
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l.length > 0);
  // The CLI writes its error on the prompt's own line ("Paste code here if
  // prompted > Login failed: …"); the prompt alone says nothing.
  const tail = lines[lines.length - 1]?.replace(
    /^.*paste code here if prompted >\s*/i,
    "",
  );
  if (!tail) return null;
  // A refused code: it was mistyped, already used, or expired (they last minutes).
  if (/login failed: request failed with status code 400/i.test(tail)) {
    return "Claude refused that code. Codes work once and expire within minutes; open the sign-in page again for a fresh one.";
  }
  return tail.slice(0, 160);
}

// A sign-in pane's command (`command` is shell text, its inputs already
// escaped; `env` is set for that process only). The pane inherits the
// daemon's launchd PATH (no ~/.local/bin, where the claude binary lives), so
// the command must carry a full PATH itself. The trailing sleep keeps a dead
// CLI's pane alive past the watcher's next 2s poll: an instantly-dying pane
// vanishes before the first capture and reduces the failure report to the
// generic fallback.
export function agentLoginPaneCommand(
  command: string,
  env: Record<string, string> = {},
): string {
  const vars = Object.entries(env)
    .map(([k, v]) => `${k}=${shellEscapeForSh(v)} `)
    .join("");
  return `PATH=${shellEscapeForSh(agentSpawnPath())} ${vars}${command}; sleep 4`;
}

export function buildLoginFlowCommand(
  email: string | undefined,
  storeDir?: string,
  browserHook?: string,
): string {
  // A profile sign-in lands in that profile's own credential store, so the
  // machine's keychain login is untouched by it. The $BROWSER hook records the
  // sign-in URL instead of opening it (see writeBrowserHook).
  return agentLoginPaneCommand(
    `claude auth login --claudeai${email ? ` --email ${shellEscapeForSh(email)}` : ""}`,
    {
      ...(storeDir ? { CLAUDE_SECURESTORAGE_CONFIG_DIR: storeDir } : {}),
      ...(browserHook ? { BROWSER: browserHook } : {}),
    },
  );
}

function loginUrlPath(): string {
  return path.join(CONFIG_DIR, "login-flow.url");
}

// Who the running sign-in is for, on disk, so a daemon that restarts while
// `claude auth login` waits (a restart, an auto-update) can adopt the pane.
function loginFlowMetaPath(): string {
  return path.join(CONFIG_DIR, "login-flow.json");
}

/**
 * The approval code for a sign-in that is waiting at its prompt. A sign-in
 * this process did not start (it restarted mid-flow) is adopted first: its
 * pane is still there, so a watcher picks it up and reports the outcome.
 */
export async function submitLoginCode(code: string): Promise<string> {
  if (!loginFlowActive) {
    let meta: { email?: string; profile?: string } = {};
    try {
      await accountFlowHost().tmuxExec(["has-session", "-t", LOGIN_FLOW_TMUX], {
        timeout: 3000,
      });
      meta = JSON.parse(fs.readFileSync(loginFlowMetaPath(), "utf-8"));
    } catch {
      throw new Error("This sign-in has ended. Start again.");
    }
    const gen = ++loginFlowGeneration;
    loginFlowActive = true;
    log(
      `[LOGIN-FLOW] adopted the running sign-in${meta.profile ? ` for profile "${meta.profile}"` : ""}`,
    );
    void watchLoginFlow(meta.email, gen, meta.profile, false, true)
      .catch((err) =>
        log(
          `[LOGIN-FLOW] watcher failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      )
      .finally(() => {
        if (gen === loginFlowGeneration) loginFlowActive = false;
      });
  }
  await submitApprovalCode(
    (args) => accountFlowHost().tmuxExec(args, { timeout: 3000 }),
    LOGIN_FLOW_TMUX,
    code,
  );
  return "login_code_submitted";
}

/** A utility tmux pane running one command (a sign-in the CLI wants a TTY for); a pane of that name is replaced. */
export async function startUtilityPane(
  name: string,
  command: string,
): Promise<void> {
  await accountFlowHost()
    .killTmuxSessionAndTree(name)
    .catch(() => {});
  await accountFlowHost().tmuxExec(
    ["new-session", "-d", ...TMUX_SIZE_ARGS, "-s", name, command],
    { timeout: 5000 },
  );
}

/**
 * A cloud agent provider's own sign-in (`codex login` for Codex Cloud), run
 * like the Claude one above: in a utility pane with the agents' PATH, where
 * it opens this machine's browser. Nothing watches the pane: the web's
 * Connect dialog checks the login until it lands (cloud_agent_login). A
 * machine with no browser of its own (a cloud host) cannot finish that sign-in,
 * so the dialog says how to sign in there instead.
 */
export async function runCloudAgentLogin({
  argv,
  headlessArgv,
  missing,
  deviceCode,
}: CloudAgentLoginCommand): Promise<CloudAgentDeviceCode | void> {
  // A CLI that is not there would die in the pane, and the dialog would wait out its whole sign-in for nothing.
  if (!whichBin(argv[0], agentSpawnPath())) throw new Error(missing);
  const pane = `${argv[0]}-login-flow`;
  // The person is on another device, or this machine has no browser: the
  // headless sign-in prints a page and a code that finish it anywhere.
  if (headlessArgv && (deviceCode || isRemoteDevice())) {
    await startUtilityPane(
      pane,
      agentLoginPaneCommand(headlessArgv.map(shellEscapeForSh).join(" ")),
    );
    log(`[LOGIN-FLOW] started \`${headlessArgv.join(" ")}\` (tmux ${pane})`);
    const deadline = Date.now() + 30_000;
    let text = "";
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1000));
      try {
        text = (
          await accountFlowHost().tmuxExec(
            ["capture-pane", "-p", "-J", "-t", pane],
            {
              timeout: 3000,
            },
          )
        ).stdout;
      } catch {
        break;
      }
      const prompt = deviceCodePrompt(text);
      if (prompt) return prompt;
    }
    throw new Error(
      summarizeLoginPaneTail(text) ??
        `${headlessArgv.join(" ")} printed no sign-in code`,
    );
  }
  if (isRemoteDevice()) {
    throw new Error(
      `${deviceLabel()} has no browser to finish the sign-in. In a terminal there, run this, then open the link it prints on any device: ${(headlessArgv ?? argv).join(" ")}`,
    );
  }
  await startUtilityPane(
    pane,
    agentLoginPaneCommand(argv.map(shellEscapeForSh).join(" ")),
  );
  log(`[LOGIN-FLOW] started \`${argv.join(" ")}\` (tmux ${pane})`);
}

// `openBrowser` false: the person is on another device (the phone), finishing
// through the code-paste URL the watcher reports, so nothing opens here.
export async function startLoginFlow(
  email: string | undefined,
  force = false,
  profile?: string,
  openBrowser = true,
): Promise<string> {
  // A second click while a flow is live joins it — the browser tab is already
  // open, and a second `claude auth login` would fight it for the callback
  // port. A FORCED relaunch (the banner's "reopen" action) supersedes it
  // instead: bump the generation (silences the old watcher), kill its pane,
  // start fresh.
  if (loginFlowActive && !force) return "login_flow_already_running";
  // A profile sign-in writes only into that profile's store. On a Claude Code
  // that has been PROVED to ignore the store, that credential is deleted on the
  // next beat, so opening a browser would spend a real sign-in on nothing. Say
  // that instead of taking it. A verdict we never reached does not block.
  if (profile && secureStorageSupport && !secureStorageSupport.supported) {
    throw new Error(
      "This machine's Claude Code ignores per-account credential stores, so a sign-in here would be discarded — " +
        "update Claude Code, or run `claude auth login` in a terminal to change the machine's own login",
    );
  }
  const gen = ++loginFlowGeneration;
  loginFlowActive = true;
  try {
    fs.rmSync(loginUrlPath(), { force: true });
    fs.writeFileSync(loginFlowMetaPath(), JSON.stringify({ email, profile }), {
      mode: 0o600,
    });
    const hook = writeBrowserHook("login-browser-hook.sh", loginUrlPath());
    await startUtilityPane(
      LOGIN_FLOW_TMUX,
      buildLoginFlowCommand(
        email,
        profile ? profileStoreDir(profile) : undefined,
        hook,
      ),
    );
    log(
      `[LOGIN-FLOW] started browser sign-in${email ? ` for ${email}` : ""}${profile ? ` into profile "${profile}"` : ""} (tmux ${LOGIN_FLOW_TMUX})${force ? " [forced relaunch]" : ""}`,
    );
    void watchLoginFlow(email, gen, profile, openBrowser)
      .catch((err) =>
        log(
          `[LOGIN-FLOW] watcher failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      )
      .finally(() => {
        if (gen === loginFlowGeneration) loginFlowActive = false;
      });
    return "login_flow_started";
  } catch (err) {
    if (gen === loginFlowGeneration) loginFlowActive = false;
    throw err;
  }
}

// Poll until the CLI says it signed in with a healthy credential on file, the
// pane dies (the CLI exited: its last words say whether it signed in), or the
// timeout lapses (abandoned browser tab).
async function watchLoginFlow(
  requestedEmail: string | undefined,
  gen: number,
  profile?: string,
  openBrowser = true,
  // Adopted from an earlier daemon: its URL was reported already.
  adopted = false,
): Promise<void> {
  const deadline = Date.now() + LOGIN_FLOW_TIMEOUT_MS;
  let lastPane = "";
  let urlHandled = adopted;
  const readCredential = profile
    ? () => readProfileStoreCredentialsAsync(profile)
    : readActiveCredentialAsync;

  // The keychain and the pane are read off the loop: this polls every 2s for
  // the whole sign in, and a busy keychain answered `security` in 2 to 3s.
  // The CLI's own "Login successful." is the proof the sign-in happened: a
  // changed credential alone is not, because an account switch rewrites the
  // keychain too, and on 2026-10-04 one did mid-flow, confirming a sign-in
  // nobody finished, under the wrong account, and reviving 26 sessions on it.
  // A re-login into the same account can leave the blob byte-identical, so
  // the hash is no proof either way; health says the credential is usable.
  const confirmedNow = async (): Promise<boolean> => {
    if (!loginPaneSucceeded(lastPane)) return false;
    return credentialHealth(await readCredential(), Date.now()).pushable;
  };

  const finishRejected = async (reason: string): Promise<void> => {
    log(`[LOGIN-FLOW] rejected: ${reason}`);
    await accountFlowHost()
      .killTmuxSessionAndTree(LOGIN_FLOW_TMUX)
      .catch(() => {});
    fs.rmSync(loginUrlPath(), { force: true });
    await accountFlowHost()
      .syncService()
      ?.completeLoginFlow("rejected", requestedEmail, reason, profile)
      .catch((err) => {
        log(
          `[LOGIN-FLOW] outcome report failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        return 0;
      });
  };

  const finishConfirmed = async (): Promise<void> => {
    if (profile) {
      // The store now holds whatever account the browser signed into; adopt
      // it only once it has proved to be the profile's own.
      let identity: { email?: string };
      try {
        identity = await adoptProfileStoreCredential(profile);
      } catch (err) {
        return finishRejected(err instanceof Error ? err.message : String(err));
      }
      log(
        `[LOGIN-FLOW] confirmed — profile "${profile}" signed in again${identity.email ? ` as ${identity.email}` : ""}`,
      );
      await accountFlowHost()
        .killTmuxSessionAndTree(LOGIN_FLOW_TMUX)
        .catch(() => {});
      accountFlowHost()
        .sendHeartbeat()
        .catch(() => {});
      await accountFlowHost()
        .syncService()
        ?.completeLoginFlow(
          "confirmed",
          identity.email ?? requestedEmail,
          undefined,
          profile,
        )
        .catch((err) => {
          log(
            `[LOGIN-FLOW] outcome report failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          return 0;
        });
      return;
    }
    const email = activeAccountSummary()?.email ?? requestedEmail;
    log(`[LOGIN-FLOW] confirmed${email ? ` — signed in as ${email}` : ""}`);
    await accountFlowHost()
      .killTmuxSessionAndTree(LOGIN_FLOW_TMUX)
      .catch(() => {});
    // Fold the fresh login into its saved profile + the web's inventory now,
    // not on the next beat.
    await resnapshotIfActiveFresher().catch(() => {});
    accountFlowHost()
      .sendHeartbeat()
      .catch(() => {});
    // Remote Macs ride the push rail: a CHANGED blob push triggers the
    // remote auth-blocked revive on its own.
    pushCredentialToRemoteHosts("login_flow").catch(() => {});
    const revived = await accountFlowHost()
      .syncService()
      ?.completeLoginFlow("confirmed", email)
      .catch((err) => {
        log(
          `[LOGIN-FLOW] outcome report failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        return 0;
      });
    if (revived)
      log(
        `[LOGIN-FLOW] server queued revive for ${revived} auth-blocked session(s)`,
      );
  };

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, LOGIN_FLOW_POLL_MS));
    // Superseded by a forced relaunch — the pane under our name is the NEW
    // flow's; touching or reporting anything now would sabotage it.
    if (gen !== loginFlowGeneration) return;
    if (!urlHandled)
      urlHandled = handleSignInUrl(
        loginUrlPath(),
        lastPane,
        openBrowser,
        (url) => {
          log("[LOGIN-FLOW] sign-in URL ready");
          accountFlowHost()
            .syncService()
            ?.reportLoginFlowUrl(url)
            .catch((err) => {
              log(
                `[LOGIN-FLOW] url report failed: ${err instanceof Error ? err.message : String(err)}`,
              );
            });
        },
      );
    // Keep the freshest pane content so a dying CLI still leaves us its last
    // words; a capture failure means the pane (= the CLI) is gone.
    try {
      lastPane = (
        await accountFlowHost().tmuxExec(
          ["capture-pane", "-p", "-t", LOGIN_FLOW_TMUX],
          {
            timeout: 3000,
          },
        )
      ).stdout;
    } catch {
      // A slow tmux under load fails a capture too; only a missing session
      // means the CLI is gone (the mint flow's rule, 2026-09-01).
      try {
        await accountFlowHost().tmuxExec(
          ["has-session", "-t", LOGIN_FLOW_TMUX],
          {
            timeout: 3000,
          },
        );
        continue;
      } catch {}
      // The CLI exited; its last capture says whether it signed in.
      if (await confirmedNow()) return finishConfirmed();
      const tail = summarizeLoginPaneTail(lastPane);
      return finishRejected(
        tail ?? "the sign-in window closed before completing",
      );
    }
    if (await confirmedNow()) return finishConfirmed();
  }
  if (gen !== loginFlowGeneration) return;
  return finishRejected("timed out waiting for the browser sign-in");
}

/** A $BROWSER hook: CC hands it the OAuth URL as its one argument, and the hook records it at `urlPath` instead of opening it. */
export function writeBrowserHook(name: string, urlPath: string): string {
  const hook = path.join(CONFIG_DIR, name);
  fs.writeFileSync(
    hook,
    `#!/bin/sh\nprintf '%s\\n' "$1" > ${shellEscapeForSh(urlPath)}\n`,
    { mode: 0o700 },
  );
  return hook;
}

/**
 * Once the hook has recorded the sign-in URL: open it here when the person is
 * at this machine, and hand `report` the code-paste URL, which finishes on any
 * device (oauthCodePaste.ts). True once handled.
 */
export function handleSignInUrl(
  urlPath: string,
  pane: string,
  openHere: boolean,
  report: (url: string) => void,
): boolean {
  let url = "";
  try {
    url = fs.readFileSync(urlPath, "utf-8").trim();
  } catch {}
  if (!url.startsWith("http")) return false;
  if (openHere) openInDefaultBrowser(url);
  report(codePasteSignInUrl(url, pane) ?? url);
  return true;
}

function openInDefaultBrowser(url: string): void {
  spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], {
    stdio: "ignore",
    detached: true,
  }).unref();
}
