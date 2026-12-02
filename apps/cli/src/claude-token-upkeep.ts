import { MintFlowControl } from "./mintFlowControl.js";
import * as path from "path";
import { isRemoteDevice } from "./remote/device.js";
import {
  listProfiles,
  activeProfileName,
  activeCredentialExpiresAt,
  refreshActiveCredential,
  readActiveOauth,
  readProfileSecretCredentialsAsync,
  writeAccountToken,
  fetchRateLimitFingerprint,
  sameAccountFingerprint,
  attributeFingerprintToProfile,
  extractSetupToken,
  resnapshotIfActiveFresher,
} from "./ccAccounts.js";
import * as fs from "fs";
import {
  hasLiveClaudeOnActiveCredential,
  liveClaudeSessions,
} from "./ccLiveGate.js";
import {
  agentLoginPaneCommand,
  writeBrowserHook,
  startUtilityPane,
  handleSignInUrl,
  summarizeLoginPaneTail,
  absorbProfileStores,
  accountFlowHost,
} from "./claude-sign-in.js";
import { log } from "./daemon-log.js";
import { pushCredentialToRemoteHosts } from "./remote-credential-push.js";
import { defaultConfigDir } from "./config/configDir.js";

const CONFIG_DIR = defaultConfigDir();

// Setup-token mint flow (switch_account {mint}): a person asked, from
// Settings, for a fixed one-year token on ONE saved profile (ccAccounts.ts,
// "Per-account setup-token"). Anthropic issues it only through a browser
// sign-in, so this is a guided act and never runs on its own. The CLI's own
// `setup-token` runs the OAuth flow and prints the token; this block (1) runs
// it in a utility pane with $BROWSER pointed at a hook that RECORDS the
// sign-in URL, (2) opens that URL in the machine's default browser and reports
// it, so the web can offer the page again if the tab was closed, (3) reads the
// token off the pane, (4) proves it belongs to the profile by comparing
// rate-limit fingerprints with the profile's own credential (the browser may
// have been signed into another account; the token itself can't say whose it
// is), (5) stores it under that profile. Outcome goes back through
// reportMintFlow, the web's reactive state channel — the same shape as the
// login flow above.

export const MINT_FLOW_TMUX = "cc-mint-flow";
const MINT_FLOW_TIMEOUT_MS = 5 * 60 * 1000;
const MINT_FLOW_POLL_MS = 2000;
export const mintFlow = new MintFlowControl();

export function mintUrlPath(): string {
  return path.join(CONFIG_DIR, "mint-flow.url");
}

// Same PATH rule as the login flow (the pane inherits launchd's PATH); the
// trailing sleep keeps a dying CLI's last words capturable.
export function buildMintFlowCommand(hookPath: string): string {
  return agentLoginPaneCommand("claude setup-token", { BROWSER: hookPath });
}

export async function startMintFlow(
  profile: string,
  force = false,
  startedAt?: number,
): Promise<string> {
  return mintFlow.run(async () => {
    if (isRemoteDevice()) {
      throw new Error(
        "Remote devices run a pushed copy of the primary's credential — mint on the primary machine",
      );
    }
    const gen = mintFlow.begin(startedAt, force);
    if (gen === null) return "mint_flow_already_running";
    try {
      const meta = listProfiles().find((p) => p.name === profile);
      if (!meta)
        throw new Error(`no saved profile "${profile}" on this machine`);
      fs.rmSync(mintUrlPath(), { force: true });
      const hook = writeBrowserHook("mint-browser-hook.sh", mintUrlPath());
      await startUtilityPane(MINT_FLOW_TMUX, buildMintFlowCommand(hook));
      log(
        `[MINT-FLOW] started setup-token mint for "${profile}"${meta.email ? ` (${meta.email})` : ""}${force ? " [forced relaunch]" : ""}`,
      );
      void watchMintFlow(profile, meta.email, gen, startedAt)
        .catch((err) =>
          log(
            `[MINT-FLOW] watcher failed: ${err instanceof Error ? err.message : String(err)}`,
          ),
        )
        .finally(() => {
          if (mintFlow.current(gen)) mintFlow.active = false;
        });
      return "mint_flow_started";
    } catch (err) {
      if (mintFlow.current(gen)) mintFlow.active = false;
      throw err;
    }
  });
}

/** The profile's own access token when it is still usable, for the direct
 *  fingerprint comparison. The active profile's lives in the keychain; a
 *  dormant profile's in its snapshot (store overlay applied). A dormant grant
 *  is NOT refreshed here — that is the maintenance tick's job, and a live
 *  session may hold it. Null = no usable token, fall back to attribution. */
async function comparableAccessToken(profile: string): Promise<string | null> {
  const now = Date.now();
  if (activeProfileName() === profile) {
    if (((await activeCredentialExpiresAt()) ?? 0) <= now + 60_000) {
      await refreshActiveCredential().catch(() => null);
    }
    const token = readActiveOauth()?.accessToken;
    return typeof token === "string" && token ? token : null;
  }
  const raw = await readProfileSecretCredentialsAsync(profile);
  if (!raw) return null;
  try {
    const oauth = JSON.parse(raw)?.claudeAiOauth;
    const token = oauth?.accessToken;
    if (typeof token !== "string" || !token) return null;
    if (typeof oauth.expiresAt === "number" && oauth.expiresAt <= now + 60_000)
      return null;
    return token;
  } catch {
    return null;
  }
}

async function watchMintFlow(
  profile: string,
  email: string | undefined,
  gen: number,
  startedAt?: number,
): Promise<void> {
  const deadline = Date.now() + MINT_FLOW_TIMEOUT_MS;
  let lastPane = "";
  let urlHandled = false;

  // `storedFor` is the profile the token actually landed under — the requested
  // profile in the common case, another saved profile when the browser was
  // signed into that account instead (see attributeFingerprint).
  const finish = async (
    status: "confirmed" | "rejected",
    rawReason?: string,
    storedFor?: string,
    token?: string,
  ): Promise<void> =>
    mintFlow.run(async () => {
      if (!mintFlow.current(gen)) return;
      if (token && storedFor) writeAccountToken(storedFor, token);
      // The reason renders inline in the Settings dialog — keep it one line.
      const reason = rawReason?.replace(/\s+/g, " ").trim().slice(0, 240);
      await accountFlowHost()
        .killTmuxSessionAndTree(MINT_FLOW_TMUX)
        .catch(() => {});
      fs.rmSync(mintUrlPath(), { force: true });
      const owner = storedFor ?? profile;
      log(
        `[MINT-FLOW] ${status}${reason ? `: ${reason}` : ""}${status === "confirmed" ? ` — token stored for "${owner}"` : ""}`,
      );
      // The token's metadata reaches the web on the inventory beat; push it now.
      if (status === "confirmed")
        accountFlowHost()
          .sendHeartbeat()
          .catch(() => {});
      const ownerEmail =
        owner === profile
          ? email
          : listProfiles().find((p) => p.name === owner)?.email;
      await accountFlowHost()
        .syncService()
        ?.reportMintFlow(
          status,
          owner,
          ownerEmail,
          reason,
          undefined,
          startedAt,
        )
        .catch((err) => {
          log(
            `[MINT-FLOW] outcome report failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      mintFlow.active = false;
    });

  const storeMinted = async (token: string): Promise<void> => {
    let owner: string | null = null;
    let caveat: string | undefined;
    try {
      const mine = await comparableAccessToken(profile);
      const [mineRes, minted] = await Promise.all([
        mine
          ? fetchRateLimitFingerprint(mine).then(
              (fp) => ({ fp }),
              (err) => ({ err }),
            )
          : Promise.resolve({ err: new Error("no usable saved credential") }),
        fetchRateLimitFingerprint(token),
      ]);
      const compared = "fp" in mineRes;
      if (compared && sameAccountFingerprint(mineRes.fp, minted)) {
        owner = profile;
      } else {
        // Not proven by the direct comparison. The usage snapshots of every
        // saved profile are the other witness: they name the account whose
        // windows the new token shares, which may be another saved profile
        // (the browser was signed into that one) — still worth keeping there.
        owner = attributeFingerprintToProfile(minted);
        // Only the direct comparison can rule `profile` out. When it never ran
        // (a dead login, an expired access token, a probe that threw), a
        // snapshot pointing back at `profile` is the best evidence there is.
        if (owner === profile && compared) owner = null;
        if (!owner && !compared) {
          // Nothing could vouch either way: the saved login is dead or stale,
          // which is one of the reasons a person mints a token in the first
          // place. The guided flow told them which account to sign into;
          // store it, and say plainly that the identity was not checked.
          owner = profile;
          caveat = `stored without an identity check — the saved login for ${email ?? profile} could not vouch for the account the browser signed into`;
        }
      }
      if (!owner) {
        return finish(
          "rejected",
          `the browser signed into a different Claude account than ${email ?? profile} (and none of the other saved accounts) — sign out of claude.ai, sign in as ${email ?? profile}, and try again`,
        );
      }
      return await finish("confirmed", caveat, owner, token);
    } catch (err) {
      return finish(
        "rejected",
        `could not verify or store the token: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, MINT_FLOW_POLL_MS));
    if (!mintFlow.current(gen)) return;
    if (!urlHandled)
      urlHandled = handleSignInUrl(mintUrlPath(), lastPane, true, (url) => {
        log(
          `[MINT-FLOW] sign-in page opened in the default browser for "${profile}"`,
        );
        accountFlowHost()
          .syncService()
          ?.reportMintFlow("pending", profile, email, undefined, url, startedAt)
          .catch((err) => {
            log(
              `[MINT-FLOW] url report failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
      });
    let pane: string;
    try {
      // -J joins wrapped lines: the token is ~100 chars and the pane is narrower.
      pane = accountFlowHost().tmuxExecSync(
        ["capture-pane", "-p", "-J", "-t", MINT_FLOW_TMUX],
        {
          timeout: 3000,
        },
      );
    } catch {
      // A capture can fail because tmux was slow under load (2026-09-01: a 3s
      // timeout mid-flow was read as "CLI exited" and killed a live approval).
      // Only a missing session means the CLI is gone.
      try {
        accountFlowHost().tmuxExecSync(["has-session", "-t", MINT_FLOW_TMUX], {
          timeout: 3000,
        });
        continue;
      } catch {}
      // Pane gone = the CLI exited; its last capture may still hold the token.
      const late = extractSetupToken(lastPane);
      if (late) return storeMinted(late);
      const tail = summarizeLoginPaneTail(lastPane);
      return finish(
        "rejected",
        tail ??
          "claude setup-token exited before the browser approval completed",
      );
    }
    lastPane = pane;
    const token = extractSetupToken(pane);
    if (token) return storeMinted(token);
  }
  return finish(
    "rejected",
    "timed out waiting for the browser approval (5 min)",
  );
}

// Keep THIS machine's Claude Code login from lapsing. A running `claude`
// self-refreshes its ~8h access token from the stored refresh token; nothing
// does when no session runs, so an idle grant eventually expires ("Login
// expired · run /login"). On a slow tick, if the active login is near/past
// expiry, mint a fresh token from the refresh token and write it back — then
// re-snapshot the covering saved profile so a manual /login (or this refresh)
// never leaves a dormant profile carrying stale tokens.
//
// Primary devices only (same gate as the remote push): remotes run a pushed
// COPY of this credential and must never rotate the shared refresh token, or
// they'd invalidate the laptop's.
//
// The second gate is the live one. The expiry threshold was doing that job by
// accident — a live claude keeps expiry ~8h out, so the daemon usually acted
// only in idle gaps — but "usually" is not a rule, and the race it loses is not
// cosmetic: a refresh token is single use, so the second of two refreshes is
// refused and one of the two copies is stranded. So when a live claude holds
// the active credential the daemon stands back and reads back what the CLI
// rotated instead (ccLiveGate.ts, resnapshotIfActiveFresher).
export const CC_TOKEN_MAINT_INTERVAL_MS = 10 * 60 * 1000;
export const CC_FLEET_TICK_MS = 60 * 1000;
// Claude Code re-reads its credential store about every 30s (measured on
// 2.1.286), so a session on the fleet store is on the new account by then.
export const FLEET_REREAD_WAIT_MS = 40 * 1000;
const CC_TOKEN_REFRESH_THRESHOLD_MS = 30 * 60 * 1000;
let ccTokenMaintInFlight = false;

export async function maintainActiveCcToken(reason: string): Promise<void> {
  if (isRemoteDevice() || ccTokenMaintInFlight) return;
  ccTokenMaintInFlight = true;
  try {
    // Ids restored from disk hold the gate closed until this proves their pane
    // is gone, so the reconcile runs before the gate is read, not after.
    await accountFlowHost().reconcileLiveClaudeGate();
    const expiresAt = await activeCredentialExpiresAt();
    if (
      expiresAt != null &&
      expiresAt - Date.now() < CC_TOKEN_REFRESH_THRESHOLD_MS
    ) {
      if (hasLiveClaudeOnActiveCredential()) {
        const active = activeProfileName();
        const holders = liveClaudeSessions().filter(
          (s) => !s.account || s.account === active,
        );
        log(
          `[CC-AUTH] Refresh deferred: ${holders.length} live claude session(s) hold the active credential ` +
            `(${holders.map((s) => s.id).join(", ")}) — reading back what the CLI rotates (${reason})`,
        );
      } else {
        const res = await refreshActiveCredential();
        if (res.refreshed) {
          const mins = Math.round(
            ((res.expiresAt ?? Date.now()) - Date.now()) / 60000,
          );
          log(
            `[CC-AUTH] Refreshed active login (${mins}m to next expiry; ${reason})`,
          );
          // The remotes run a pushed copy — hand them the fresh token now rather
          // than on the next tick.
          pushCredentialToRemoteHosts("token_refresh").catch(() => {});
        } else {
          log(`[CC-AUTH] Proactive refresh skipped: ${res.reason} (${reason})`);
        }
      }
    }
    // Sessions on per-profile stores rotate there; fold that back first so the
    // snapshots (and, for the active profile, the keychain) never lag a live
    // session's rotation by more than one tick.
    await absorbProfileStores().catch((err) =>
      log(
        `[CC-STORE] absorb failed: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
    // Propagate a fresher active credential into its saved profile: a manual
    // /login, the refresh above, or — when the gate deferred — the rotation a
    // live claude performed. Cheap no-op when already in step.
    const updated = await resnapshotIfActiveFresher({
      warn: (m) => log(`[CC-AUTH] ${m}`),
    });
    if (updated)
      log(
        `[CC-AUTH] Re-snapshotted profile "${updated}" from fresher active login`,
      );
  } catch (err) {
    log(
      `[CC-AUTH] Token maintenance failed (${reason}): ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    ccTokenMaintInFlight = false;
  }
}
