import { REAP_FIELD_SEP } from "./orphan-reap-policy.js";
import { deviceId, isRemoteDevice } from "./remote/device.js";
import {
  readDeviceAccountBearer,
  writeDeviceAccountStamp,
  deviceClaimSettled,
  DEVICE_CLAIM_PROOF_RETRY_MS,
  type DeviceClaimResult,
} from "./deviceAccount.js";
import {
  hasLiveClaudeOnActiveCredential,
  liveClaudeProfiles,
} from "./ccLiveGate.js";
import {
  getAccountsHeartbeatPayloadAsync,
  autoSaveActiveProfile,
  migrateLegacyProfileNames,
  verifyActiveIdentity,
  readOauthAccount,
} from "./ccAccounts.js";
import {
  activeCodexProfileName,
  autoSaveActiveCodexProfile,
  getCodexAccountsHeartbeatPayload,
  migrateLegacyCodexProfileNames,
  refreshCodexUsageSnapshots,
} from "./codexAccounts.js";
import {
  codexPaneListFormat,
  markCodexPaneLive,
  parseCodexPaneRows,
  reconcileCodexPanes,
  staleCodexPanes,
} from "./codexPaneRegistry.js";
import { defaultConfigDir } from "./config/configDir.js";
import { log, logConvexFailure } from "./daemon-log.js";
import { heartbeatHost } from "./heartbeat-host.js";
import { reconcileLiveClaudeGate } from "./heartbeat-fields.js";

const CONFIG_DIR = defaultConfigDir();

// Per-account usage snapshots: probe the OAuth usage API for the active login
// and every saved profile with a live token, cache to ~/.codecast/cc-usage.json.
// The next heartbeat picks the file change up via the payload's mtime-keyed
// cache, so the web's meters follow within a beat. Primary devices only —
// remotes have no profile inventory of their own.
export const CC_USAGE_REFRESH_INTERVAL_MS = 5 * 60 * 1000;

let ccUsageRefreshInFlight = false;

/**
 * Record the Codex account a pane just launched on.
 *
 * Three copies of one fact, each for a different reader: the tmux stamp (a
 * later daemon, or one that never launched this pane, reads it back), the local
 * registry (this daemon, across its own restart), and the conversation row (the
 * web, which has no other way to know). A pane whose account we cannot name is
 * still registered — unattributed, so the staleness check leaves it alone
 * rather than ordering a restart it cannot justify (ct-49528).
 */
export async function stampCodexPaneAccount(
  agentType: string,
  tmuxSession: string,
  conversationId?: string,
): Promise<void> {
  if (agentType !== "codex") return;
  let account: string | undefined;
  try {
    account = activeCodexProfileName();
  } catch {
    /* unreadable profile store — the pane is registered unattributed */
  }
  if (account) {
    await heartbeatHost()
      .setTmuxSessionOption(tmuxSession, "@codecast_codex_account", account)
      .catch(() => {});
  }
  markCodexPaneLive(tmuxSession, { account, conversationId });
  if (conversationId) {
    heartbeatHost()
      .syncServiceRef()
      ?.recordCodexAccount(conversationId, account)
      .catch(logConvexFailure);
  }
}

/** Rebuild the Codex pane registry from the live tmux list. A tmux that could
 *  not be reached is not evidence of an empty machine, so the registry is left
 *  as it stands — except when tmux says it has no server at all, which IS that
 *  evidence and is what clears the registry after a reboot. */
async function reconcileCodexPaneRegistry(): Promise<void> {
  let stdout: string;
  try {
    ({ stdout } = await heartbeatHost().tmuxExec(
      ["list-sessions", "-F", codexPaneListFormat(REAP_FIELD_SEP)],
      { timeout: 5000 },
    ));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/no server running|no such file or directory/i.test(msg)) return;
    stdout = "";
  }
  reconcileCodexPanes(parseCodexPaneRows(stdout, REAP_FIELD_SEP));
}

// The last set reported, so a condition the user has not fixed yet does not
// reprint every five minutes for as long as the pane lives.
let lastStaleCodexNote = "";

/** Log the panes still running a previous Codex account, when that set changes.
 *  Failures are swallowed on purpose: a corrupt profile index must cost the
 *  note, never the usage refresh it runs beside. */
function noteStaleCodexPanes(): void {
  let note: string;
  try {
    note = staleCodexPanes(activeCodexProfileName())
      .map((p) => `${p.id}(${p.account})`)
      .join(", ");
  } catch {
    return;
  }
  if (note === lastStaleCodexNote) return;
  lastStaleCodexNote = note;
  if (note)
    log(
      `[ACCOUNTS] Codex pane(s) still on a previous account — restart to move them: ${note}`,
    );
}

// Codex per-account usage: enroll/refresh the active login's profile, probe
// the active account via the real ~/.codex (RPC + rollout-log model mix), then
// probe each dormant profile via its CODEX_HOME snapshot dir. Shares the
// cc-usage cadence; the heartbeat reads the cache file via its mtime-keyed
// payload. Codex logins are pushed one-way from the primary
// (remote/agentAuth.ts); a remote never probes or snapshots its copy — the
// app-server probe can refresh tokens, and a host that refreshes on a timer
// is a host that rotates the laptop's grant.
let codexUsageRefreshInFlight = false;

export async function maintainCodexUsageSnapshot(
  reason: string,
  opts: { force?: boolean } = {},
): Promise<void> {
  if (isRemoteDevice()) return;
  if (codexUsageRefreshInFlight) return;
  codexUsageRefreshInFlight = true;
  try {
    // Same tick, because the two answer one question together: which account is
    // live now, and which panes are still spending a different one.
    await reconcileCodexPaneRegistry();
    noteStaleCodexPanes();
    const res = await refreshCodexUsageSnapshots(
      opts.force ? { minIntervalMs: 0 } : {},
    );
    if (res.probed.length > 0 || res.failed.length > 0) {
      const failNote = res.failed.length
        ? ` failed=${res.failed.map((f) => `${f.name}(${f.reason})`).join(",")}`
        : "";
      const backendNote = res.backend_failed.length
        ? ` backend_failed=${res.backend_failed.map((f) => `${f.name}(${f.reason})`).join(",")}`
        : "";
      log(
        `[ACCOUNTS] Codex usage refreshed for ${res.probed.length} account(s) (${reason})${failNote}${backendNote}`,
      );
    }
  } catch (err) {
    log(
      `[ACCOUNTS] Codex usage refresh failed (${reason}): ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    codexUsageRefreshInFlight = false;
  }
}

// `force` (the web's refresh button) probes every account regardless of the
// per-account throttle, and queues behind a tick already in flight instead of
// silently dropping — a click that does nothing reads as a broken button.
let ccUsageRefreshInFlightPromise: Promise<void> | null = null;

export async function maintainCcUsageSnapshots(
  reason: string,
  opts: { force?: boolean } = {},
): Promise<void> {
  if (isRemoteDevice()) return;
  if (ccUsageRefreshInFlight) {
    if (!opts.force) return;
    await ccUsageRefreshInFlightPromise?.catch(() => {});
  }
  const run = maintainCcUsageSnapshotsInner(reason, opts);
  ccUsageRefreshInFlightPromise = run;
  return run;
}

async function maintainCcUsageSnapshotsInner(
  reason: string,
  opts: { force?: boolean },
): Promise<void> {
  ccUsageRefreshInFlight = true;
  try {
    // Prove whose the machine's login is while we are already talking to the
    // account API. Everything that names the active account reads this cache,
    // and a wrong name here is what let one token be saved under three
    // profiles (see the identity block in ccAccounts.ts).
    const identity = await verifyActiveIdentity();
    if (identity && identity.uuid !== readOauthAccount()?.accountUuid) {
      log(
        `[ACCOUNTS] active login is ${identity.email ?? identity.uuid} — ~/.claude.json still labels it ` +
          `${readOauthAccount()?.emailAddress ?? "unknown"}; using the verified identity`,
      );
    }
    await reconcileLiveClaudeGate();
    const { refreshUsageSnapshots } = await import("./ccUsagePoll.js");
    const res = await refreshUsageSnapshots({
      ...(opts.force ? { minIntervalMs: 0 } : {}),
      heldProfiles: liveClaudeProfiles(),
      activeHeld: hasLiveClaudeOnActiveCredential(),
    });
    if (
      res.probed.length > 0 ||
      res.failed.length > 0 ||
      res.expired.length > 0
    ) {
      const failNote = res.failed.length
        ? ` failed=${res.failed.map((f) => `${f.name}(${f.reason})`).join(",")}`
        : "";
      const rotatedNote = res.rotated.length
        ? ` rotated=${res.rotated.join(",")}`
        : "";
      const expiredNote = res.expired.length
        ? ` login-expired=${res.expired.join(",")}`
        : "";
      log(
        `[ACCOUNTS] Usage refreshed for ${res.probed.length} account(s) (${reason})${rotatedNote}${expiredNote}${failNote}`,
      );
    }
  } catch (err) {
    log(
      `[ACCOUNTS] Usage refresh failed (${reason}): ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    ccUsageRefreshInFlight = false;
  }
}

// Auto-enroll the machine's active CC login as a saved profile: after a fresh
// /login the account just appears in the web switcher, no save step. One
// attempt per account per daemon lifetime — a failure (e.g. API-key login,
// keychain hiccup) falls back to the Settings page's manual save CTA instead
// of retrying every beat. Remote devices run a pushed COPY of the primary's
// credential, so profiles are only ever saved on the primary.
const autoSaveDecidedAccounts = new Set<string>();

let profileNamesMigrated = false;

export async function maybeAutoSaveAccount(): Promise<void> {
  if (isRemoteDevice()) return;
  if (!profileNamesMigrated) {
    // One-shot: profile names used to be auto-derived from the email DOMAIN
    // (claude2@almostcandid.com → almostcandid); they now come from the local
    // part (claude2). Rename still-auto-named profiles to the new form.
    profileNamesMigrated = true;
    try {
      for (const r of migrateLegacyProfileNames()) {
        log(
          `[ACCOUNTS] Renamed profile "${r.from}" → "${r.to}" (names now use the email's local part)`,
        );
      }
    } catch (err) {
      log(
        `[ACCOUNTS] Profile name migration failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  try {
    // Ride the mtime-cached payload for the per-beat check — ~/.claude.json
    // can be multi-MB, so an unconditional parse every 30s is real work.
    const payload = await getAccountsHeartbeatPayloadAsync();
    const key = payload?.active_uuid || payload?.active_email;
    if (!key || autoSaveDecidedAccounts.has(key)) return;
    if (
      payload.active_email &&
      payload.profiles.some((p) => p.email === payload.active_email)
    )
      return;
    autoSaveDecidedAccounts.add(key);
    const saved = autoSaveActiveProfile();
    if (saved) {
      log(
        `[ACCOUNTS] Auto-saved active login as profile "${saved.name}"${saved.email ? ` (${saved.email})` : ""}`,
      );
    }
  } catch (err) {
    log(
      `[ACCOUNTS] Auto-save of active login failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// Same per-beat enrollment for the Codex login: a fresh `codex login` appears
// in the inventory on the next heartbeat instead of waiting for the usage
// cycle. One attempt per account per daemon lifetime, mirroring the CC path.
// Remote devices run a pushed COPY of the primary's login (agentAuth.ts), so
// profiles are only ever saved on the primary — the same guard as
// maybeAutoSaveAccount.
const codexAutoSaveDecided = new Set<string>();

let codexProfileNamesMigrated = false;

export function maybeAutoSaveCodexAccount(): void {
  if (isRemoteDevice()) return;
  if (!codexProfileNamesMigrated) {
    codexProfileNamesMigrated = true;
    try {
      for (const r of migrateLegacyCodexProfileNames()) {
        log(
          `[ACCOUNTS] Renamed Codex profile "${r.from}" → "${r.to}" (names now use the email's local part)`,
        );
      }
    } catch (err) {
      log(
        `[ACCOUNTS] Codex profile name migration failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  try {
    const payload = getCodexAccountsHeartbeatPayload();
    const key = payload?.active_uuid || payload?.active_email;
    if (!key || codexAutoSaveDecided.has(key)) return;
    codexAutoSaveDecided.add(key);
    const saved = autoSaveActiveCodexProfile();
    if (saved) {
      log(
        `[ACCOUNTS] Auto-saved active Codex login as profile "${saved.name}"${saved.email ? ` (${saved.email})` : ""}`,
      );
    }
  } catch (err) {
    log(
      `[ACCOUNTS] Auto-save of active Codex login failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

let accountClaimWaitLogged = false;

// A handover refused for want of proof is asked again no sooner than this.
let accountClaimRetryAt = 0;

export async function claimDeviceAccountIfNeeded(): Promise<void> {
  const previous = heartbeatHost().pendingAccountClaimUser();
  const syncServiceRef = heartbeatHost().syncServiceRef();
  if (!previous || !syncServiceRef || Date.now() < accountClaimRetryAt) return;
  let result: DeviceClaimResult;
  try {
    result = await syncServiceRef.claimDeviceAccount(
      previous,
      deviceId(),
      readDeviceAccountBearer(CONFIG_DIR),
    );
  } catch (err) {
    log(
      `[AUTH] could not move sessions off the previous account: ${err instanceof Error ? err.message : String(err)}`,
    );
    return;
  }
  if (result?.pending) {
    if (!accountClaimWaitLogged) {
      log(
        `[AUTH] sessions are still owned by the previous login; waiting for that device to go offline`,
      );
      accountClaimWaitLogged = true;
    }
    return;
  }
  if (result?.more) {
    log(
      `[AUTH] moved ${result.moved ?? 0} sessions onto this account; more remain`,
    );
    return;
  }
  if (!deviceClaimSettled(result)) {
    // Kept, never discarded: the stamp is the only record of whom to claim from.
    log(
      `[AUTH] sessions stay with the previous account for now: ${result?.error ?? "not settled"}; asking again later`,
    );
    accountClaimRetryAt = Date.now() + DEVICE_CLAIM_PROOF_RETRY_MS;
    return;
  }
  if (result?.error) {
    log(
      `[AUTH] left the previous account's sessions in place: ${result.error}`,
    );
  } else if ((result?.moved ?? 0) > 0) {
    log(`[AUTH] moved ${result.moved} sessions onto this account`);
  }
  heartbeatHost().setPendingAccountClaimUser(null);
  const current = heartbeatHost().activeConfig()?.user_id;
  if (current) {
    try {
      writeDeviceAccountStamp(
        CONFIG_DIR,
        current,
        heartbeatHost().activeConfig()?.auth_token,
      );
    } catch (err) {
      log(
        `[AUTH] could not record the account stamp: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
