import { gitPlaneHeartbeatPayload } from "./git-plane-sweeps.js";
import { managedHeartbeatSessions } from "./resume-state.js";
import { subagentActiveAgoMs } from "./subagent-links.js";
import { BOOT_ID } from "./command-claims.js";
import {
  CLOUD_SESSION_SOURCES,
  cloudSessionSyncOn,
} from "@codecast/agent-clients/cloudSessionSync";
import { lastSentAgentStatus } from "./turn-markers.js";
import * as fs from "fs";
import * as os from "os";
import { wslDistroName } from "./windowsSupport.js";
import {
  ensureModelInventoryFresh,
  pendingModelInventoryPayload,
  markModelInventorySent,
} from "./modelInventory.js";
import { reconcileClaudeSettingsModel } from "./claudeDefaultModel.js";
import {
  markHarnessChangesSent,
  unsentHarnessChanges,
  withHarnessCause,
} from "./harness.js";
import {
  ensureCapabilityInventoryFresh,
  pendingCapabilityPayload,
  markCapabilityPayloadSent,
  pendingCapabilityContents,
  markCapabilityContentsSent,
  recordConvergenceSignals,
} from "./capabilities/heartbeat.js";
import { reconcileFromHeartbeat } from "./capabilities/reconcile.js";
import {
  deviceId,
  deviceLabel,
  isRemoteDevice,
  stableHostnameAsync,
} from "./remote/device.js";
import { accountSwitchRestartReason } from "./deviceAccount.js";
import { readInputIdleMs } from "./inputIdle.js";
import { hasActiveCloudWork } from "./cloud/activity.js";
import { deviceGitPubkey } from "./gitIdentity.js";
import { getAccountsHeartbeatPayloadAsync } from "./ccAccounts.js";
import { getCodexAccountsHeartbeatPayload } from "./codexAccounts.js";
import { localTailnetAsync, selfTailnet } from "./cloud/tailnet.js";
import { performUpdate, installChannel } from "./update.js";
import { hasTmux } from "./tmux.js";
import type { CloudSessionSource } from "@codecast/agent-clients/cloudSessionSync";
import type { HeartbeatTeamPolicy } from "@codecast/policy/managedPolicy";
import { teamHostHeartbeat } from "./hosts/teamMarker.js";
import { resolveSiteUrl } from "./config/types.js";
import {
  effectivePolicy,
  policySnippetAvailability,
  writeEffectivePolicyFile,
} from "./config/managedPolicy.js";
import { readProviderKeyStore } from "./providerKeyStore.js";
import { getProviderKeyPublicKey } from "./providerKeyCrypto.js";
import { defaultConfigDir } from "./config/configDir.js";
import { log } from "./daemon-log.js";
import { ensureProfileStores } from "./claude-sign-in.js";
import { hostReadinessNext } from "./remote-host-links.js";
import { wakeCloudDevice } from "./remote-credential-push.js";
import { heartbeatHost } from "./heartbeat-host.js";
import { appServerTurnProgress } from "./app-server-registry.js";
import {
  maybeAutoSaveAccount,
  maybeAutoSaveCodexAccount,
  claimDeviceAccountIfNeeded,
} from "./account-usage-maintenance.js";
import {
  logNewHarnessChanges,
  refreshUpdateAvailable,
  buildDeviceSettingsPayload,
  updateChecked,
  updateAvailable,
  syncHealthFields,
  backendOutage,
} from "./heartbeat-fields.js";

// Loaded on the first heartbeat, off the daemon's boot graph (bench/bootGraph.guard.test.ts).
let lineSlotsReporter: import("./lineSlots.js").LineSlotsReporter | null = null;

const platform = process.platform;
const CONFIG_DIR = defaultConfigDir();

// One update at a time, from either the force_update command or the device
// row's request (users.daemonHeartbeat `update_request`). `at` names the
// request this run answers, so the server takes this run's outcome for that
// request only and an old failure never overwrites a newer press.
let updateRun: {
  state: "installing" | "failed";
  error?: string;
  at?: number;
} | null = null;

// The update request whose manifest check already ran (see the heartbeat).
let updateAskChecked: number | undefined;

export async function runSelfUpdate(why: string, at?: number): Promise<void> {
  if (updateRun?.state === "installing") return;
  const currentVersion = heartbeatHost().daemonVersion() || "unknown";
  updateRun = { state: "installing", at };
  heartbeatHost().logLifecycle(
    "update_start",
    `${why} from v${currentVersion}`,
  );
  void sendHeartbeat().catch(() => {});
  await heartbeatHost().flushRemoteLogs();
  const result = await performUpdate();
  if (result.success) {
    // The refresh this daemon's successor runs on boot rewrites the
    // harness; someone asked for this update, so its changes are
    // recorded as requested, not automatic.
    try {
      fs.writeFileSync(
        heartbeatHost().updateRequestedFile()(),
        String(Date.now()),
        {
          mode: 0o600,
        },
      );
    } catch {
      /* recorded as automatic */
    }
    heartbeatHost().logLifecycle(
      "update_complete",
      `Binary replaced from v${currentVersion}, restarting`,
    );
    await heartbeatHost().flushRemoteLogs();
    heartbeatHost().restartDaemonProcess(why);
    return;
  }
  updateRun = {
    state: "failed",
    error: String(result.error ?? "unknown error").slice(-500),
    at,
  };
  heartbeatHost().logLifecycle(
    "update_failed",
    `Update failed from v${currentVersion} error=${result.error}`,
  );
  await heartbeatHost().flushRemoteLogs();
  void sendHeartbeat().catch(() => {});
}

let heartbeatTailnet:
  | ReturnType<
      typeof import("@codecast/machines/peerTransport").heartbeatTailnetField
    >
  | undefined;

export async function sendHeartbeat(): Promise<void> {
  if (
    hasActiveCloudWork(
      lastSentAgentStatus.values(),
      appServerTurnProgress.size,
      [...lastSentAgentStatus.keys()].map((sessionId) =>
        subagentActiveAgoMs(sessionId),
      ),
    )
  )
    heartbeatHost().touchHostActivity();
  const config = heartbeatHost().readConfig();
  if (!config?.auth_token || !config?.convex_url) {
    return;
  }
  // `cast auth` rewrites config.json under a running daemon. Heartbeats
  // already read that file, so the device shows up on the new account while
  // transcript sync keeps the token from startup and files sessions on the
  // old one. Exit and let the supervisor start a process that syncs as the
  // account on disk. The stamp from the previous boot is the old account.
  const switchReason = accountSwitchRestartReason(
    heartbeatHost().activeConfig()?.user_id,
    config.user_id,
  );
  if (switchReason) {
    log(
      `[AUTH] ${switchReason} — restarting so this machine syncs as the logged-in account`,
    );
    process.exit(0);
  }
  // Signed in again as the same account: the disk holds a new token while this
  // process keeps presenting the rejected one. Restart onto the new sign-in.
  const signedInConfig = heartbeatHost().activeConfig();
  if (
    heartbeatHost().ownTokenRejected() &&
    signedInConfig?.auth_token &&
    config.auth_token !== signedInConfig.auth_token
  ) {
    log(
      "[AUTH] sign-in changed on disk after this daemon's token was rejected — restarting",
    );
    process.exit(0);
  }

  // Before publishing the account inventories, make sure the active logins are
  // in them — this is what makes a new `/login` (or `codex login`) show up in
  // Settings by itself.
  await maybeAutoSaveAccount();
  maybeAutoSaveCodexAccount();

  // Dynamic-client model inventory: recollect in the background when stale; a
  // fresh set rides a beat only until the server acks it (hash-gated).
  ensureModelInventoryFresh();
  const modelInventory = pendingModelInventoryPayload();
  // Capability inventory (skills/plugins/MCP): same ride — background scan,
  // hash-gated, with an hourly liveness floor. See capabilities/heartbeat.ts.
  ensureCapabilityInventoryFresh();
  const capabilityPayload = pendingCapabilityPayload();
  const capabilityContents = pendingCapabilityContents();
  const harnessChanges = unsentHarnessChanges();
  logNewHarnessChanges(harnessChanges);
  void refreshUpdateAvailable();

  try {
    const deviceHostname = await stableHostnameAsync();
    // A slow tailscaled never holds the beat: past the wait this beat says
    // nothing about the tailnet and the call fills the cache for the next one.
    const { heartbeatTailnetField, reportedPeerTailnet } =
      await import("@codecast/machines/peerTransport");
    heartbeatTailnet ??= heartbeatTailnetField();
    const tailnet = await heartbeatTailnet(
      localTailnetAsync().then((status) =>
        reportedPeerTailnet(
          selfTailnet(status),
          status,
          Object.values(os.networkInterfaces()).flatMap((list) =>
            (list ?? []).map((a) => a.address),
          ),
        ),
      ),
      500,
    );
    const siteUrl = resolveSiteUrl(config);
    // The body is built BEFORE the request timer starts. Its fields await
    // subprocesses and file reads (ioreg, account files, sync backlog), and
    // with the timer already running those ate the whole budget under load:
    // the fetch aborted before the first byte left, the outage clock read
    // "backend down", and self-heal restarted a healthy daemon every half
    // hour (2026-09-15). The timer bounds the network round trip only.
    const body = JSON.stringify({
      api_token: config.auth_token,
      version: heartbeatHost().daemonVersion() || "unknown",
      platform,
      pid: process.pid,
      autostart_enabled: heartbeatHost().isAutostartEnabled(),
      has_tmux: hasTmux(),
      ...heartbeatHost().projectRootsHeartbeatFields(),
      // Per-repo git health (origin real? fetch ok? ahead/behind) — see gitPlane.ts.
      git_plane: gitPlaneHeartbeatPayload(),
      // The device's PUBLIC git key (gitIdentity.ts) — not a secret; the web
      // shows it so the user can grant this machine repo access.
      git_pubkey: deviceGitPubkey(),
      device_id: deviceId(),
      device_label: deviceLabel(),
      // Which daemon PROCESS is beating, so the server withholds a command
      // another daemon on this device already claimed.
      boot_id: BOOT_ID,
      // The machine's own name, kept separate from device_label (which a human
      // can override to anything). Purely a suggested default for the SSH host
      // in Settings → Devices — the daemon can't know whether it's reachable,
      // so nothing builds an attach command out of it unaided.
      device_hostname: deviceHostname,
      // The WSL distro this daemon runs in, so a Windows viewer can be handed
      // an attach command that works from PowerShell (wsl.exe -d <distro>).
      wsl_distro: wslDistroName(),
      is_remote_device: isRemoteDevice(),
      // On a team machine: its key and the Linux user this daemon runs as,
      // which is how the server knows whose user this is (hosts/team.ts).
      team_host: teamHostHeartbeat(),
      // A cloud host's own readiness (mirror, tools, [host] setup, logins on
      // disk) for the Machines page, sent only when it changes (cloud/hostReadiness.ts).
      host_readiness: isRemoteDevice() ? await hostReadinessNext() : undefined,
      // The line checkouts this machine offers (config.json `line`), sent
      // only when they change; the server places line runs by them (lineSlots.ts).
      line_slots: (lineSlotsReporter ??= new (
        await import("./lineSlots.js")
      ).LineSlotsReporter(log)).next(config),
      // Time since the last keyboard/mouse event anywhere on this machine
      // (macOS only; omitted elsewhere). Sent as a DURATION so the server can
      // anchor it to its own clock — daemon clock skew can't fake presence.
      // Powers the on-by-default machine_wide_presence push routing.
      input_idle_ms: (await readInputIdleMs()) ?? undefined,
      // Saved CC account profiles (names/emails/tiers only, never tokens) so
      // the web can render the account switcher. Recomputed when the
      // backing files change (mtime-keyed cache), so CLI-side saves and
      // fresh /logins surface on the next beat.
      cc_accounts: (await getAccountsHeartbeatPayloadAsync()) ?? undefined,
      // Codex (ChatGPT) account inventory — same shape as cc_accounts
      // (names/emails/plans + per-account usage, never tokens). Recomputed
      // when its backing files change (mtime-keyed cache).
      codex_accounts: getCodexAccountsHeartbeatPayload() ?? undefined,
      // Managed-provider-key metadata (pl-207): the device's ECDH public key
      // (not a secret — the web encrypts a key to it) + which providers have a
      // key here (ids only, never the keys). Lets the web show managed status
      // and seal a new key so Convex never sees plaintext.
      provider_key_pubkey: getProviderKeyPublicKey(CONFIG_DIR),
      managed_provider_ids: Object.keys(
        readProviderKeyStore(CONFIG_DIR),
      ).sort(),
      // What keeps this machine from reading each cloud agent provider (no
      // sign-in, expired, turned off for the account), so Settings does not
      // call it connected. Empty clears it.
      cloud_agent_blocks: heartbeatHost().cloudAgents().setupBlocks(),
      // Installed agent-feature snippets + stable mode, so the web Settings
      // page mirrors (and can toggle) this device's setup.
      settings: buildDeviceSettingsPayload(config) ?? undefined,
      // A newer CLI release this machine has not installed, for the device
      // page: "" once checked and none is newer, absent until the first check.
      // From the updater's cached manifest check, refreshed off the beat.
      update_available: updateChecked ? (updateAvailable ?? "") : undefined,
      // Whether this install can replace its own binary, and how it got here,
      // so the device page disables Update with the reason (update.ts).
      ...installChannel(),
      // The run answering the device row's update request, until restart.
      update_status: updateRun?.at !== undefined ? updateRun : undefined,
      // Changes codecast made to this machine's agent harness since the last
      // accepted beat (harness.ts), for the device's change history.
      harness_changes: harnessChanges.length > 0 ? harnessChanges : undefined,
      // Live model inventory for dynamic clients (opencode/pi), hash-gated so
      // the ~10KB list rides a beat only when it actually changed.
      model_inventory: modelInventory,
      capability_state: capabilityPayload,
      capability_contents: capabilityContents,
      // This machine's place on its tailnet (peer-transport.md); null when it is on none.
      tailnet,
      ...(await syncHealthFields()),
    });
    // Bound the request: an untimed fetch here can hang indefinitely (observed
    // on a long-running daemon), starving device presence. Fail fast + retry.
    const response = await fetch(`${siteUrl}/cli/heartbeat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(15000),
      body,
    });

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      // A rejected token is the daemon's own sign-in, not an outage: count it
      // toward authExpired, which an idle machine (nothing to sync) would
      // otherwise never reach while it looked healthy and synced nothing.
      if (response.status === 401) {
        if (!heartbeatHost().readDaemonState().authExpired)
          heartbeatHost().handleAuthFailure();
        return;
      }
      log(`Heartbeat failed: ${response.status} ${text}`);
      return;
    }
    heartbeatHost().heartbeatSupervisor().connect({
      siteUrl,
      bearer: config.auth_token,
      boot: BOOT_ID,
      machine: deviceId(),
      liveAgents: managedHeartbeatSessions.size,
      local: !isRemoteDevice(),
    });
    heartbeatHost().resetAuthFailureCount();
    // Same endpoint as the command poll: a beat that lands is proof the
    // backend is reachable, so the outage clock the poll feeds resets here
    // too. Self-heal then needs BOTH paths down for the whole threshold.
    backendOutage.markSuccess();
    void claimDeviceAccountIfNeeded();
    if (modelInventory) markModelInventorySent(modelInventory.hash);
    if (capabilityPayload) markCapabilityPayloadSent(capabilityPayload.hash);
    if (capabilityContents)
      markCapabilityContentsSent(capabilityContents.map((c) => c.hash));
    markHarnessChangesSent(harnessChanges);

    const data = await response.json();
    // The device row asks for an update (Settings > Daemon). Taken only when
    // this daemon's own check says a newer release exists, so a daemon that
    // just restarted on the new version never reinstalls it before the row clears.
    // The cached check is up to a day old, so each new request asks the
    // manifest once: a hotfix published after the last check was otherwise
    // invisible to the request until the next day (MacBook-Pro-2, 2026-11-14).
    const ask = data.update_request as { at?: number } | undefined;
    if (typeof ask?.at === "number" && updateRun?.at !== ask.at) {
      const at = ask.at;
      if (updateAvailable)
        void runSelfUpdate("update requested on the device page", at);
      else if (updateAskChecked !== at) {
        updateAskChecked = at;
        void refreshUpdateAvailable(true).then(() => {
          if (updateAvailable && updateRun?.at !== at)
            void runSelfUpdate("update requested on the device page", at);
        });
      }
    }
    if (data.commands && data.commands.length > 0) {
      log(`Received ${data.commands.length} remote command(s)`);
      await heartbeatHost().executeCommandBatch(
        data.commands,
        config,
        "HEARTBEAT",
      );
    }

    // Capability convergence: one field read + one integer store per beat,
    // then the reconciler decides whether it has anything to do (mode off =
    // one field read; revisions equal = one compare). Fire-and-forget off the
    // beat: a slow disk must never delay presence, and a failure logs and
    // waits for the next beat. The kill switch works the moment the server
    // flips capabilities_mode, no CLI ship needed.
    recordConvergenceSignals(data);
    // Cloud hosts asleep with work queued for them (cloud.requestRemoteWake).
    // Only a local daemon gets the list, and only one whose registry knows the
    // host can boot it; the wake runs in a child so a 3-minute EC2 boot never
    // blocks this loop. Off the beat, fire-and-forget.
    if (Array.isArray(data.wake_devices) && data.wake_devices.length > 0) {
      for (const w of data.wake_devices as Array<{
        device_id: string;
        label: string | null;
      }>) {
        void wakeCloudDevice(w.device_id, w.label ?? undefined);
      }
    }
    void ensureProfileStores("heartbeat");
    // Team-gated agent snippets follow the team feature flags: install when a
    // team turns chat/calls on, disable when the last team turns it off.
    // The team policy that applies to this device, mirrored like sync_mode;
    // null clears it. Profile + team merge on every read (managedPolicy.ts).
    if (data.team_policy !== undefined) {
      const next = (data.team_policy ?? undefined) as
        | HeartbeatTeamPolicy
        | undefined;
      if (
        JSON.stringify(heartbeatHost().readConfig()?.team_policy ?? null) !==
        JSON.stringify(next ?? null)
      ) {
        log(
          next
            ? `Team policy from ${next.team_name}: ${JSON.stringify(next.policy)}`
            : "Team policy cleared",
        );
        heartbeatHost().patchConfig({ team_policy: next });
        const activeConfig = heartbeatHost().activeConfig();
        if (activeConfig) activeConfig.team_policy = next;
      }
    }
    const policy = effectivePolicy(heartbeatHost().readConfig());
    writeEffectivePolicyFile(policy);
    // Snippets for capabilities the policy turns off ride the same reconcile.
    const policyAvailability = policySnippetAvailability(
      policy,
      heartbeatHost().readConfig()?.snippet_availability,
    );
    if (
      (data.snippet_availability &&
        typeof data.snippet_availability === "object") ||
      Object.keys(policyAvailability).length > 0
    ) {
      void heartbeatHost()
        .reconcileGatedSnippets({
          ...(data.snippet_availability as Record<string, boolean> | undefined),
          ...policyAvailability,
        })
        .catch((err) =>
          log(`[SNIPPET] gated reconcile failed: ${String(err).slice(0, 160)}`),
        );
    }
    if (config.user_id) {
      const userId = config.user_id;
      const apiToken = config.auth_token;
      void import("./capabilities/projectWrites.js")
        .then(({ projectWritesSetting }) =>
          reconcileFromHeartbeat({
            siteUrl,
            apiToken,
            userId,
            home: process.env.HOME || require("os").homedir(),
            projectWrites: projectWritesSetting(heartbeatHost().readConfig()),
            log,
          }),
        )
        .catch((err) =>
          log(`[capabilities] reconcile failed: ${String(err).slice(0, 160)}`),
        );
    }

    for (const [source, { field }] of Object.entries(CLOUD_SESSION_SOURCES) as [
      CloudSessionSource,
      (typeof CLOUD_SESSION_SOURCES)[CloudSessionSource],
    ][]) {
      const wanted = data[field];
      if (
        typeof wanted !== "boolean" ||
        wanted ===
          cloudSessionSyncOn(field, heartbeatHost().activeConfig()?.[field])
      )
        continue;
      log(
        `${CLOUD_SESSION_SOURCES[source].label} sync ${wanted ? "on" : "off"} (account setting)`,
      );
      heartbeatHost().patchConfig({ [field]: wanted });
      const activeConfig = heartbeatHost().activeConfig();
      if (activeConfig) activeConfig[field] = wanted;
      if (source === "claude") heartbeatHost().applyClaudeCloudSync(wanted);
      else if (wanted) heartbeatHost().cloudAgents().syncTurnedOn(source);
    }

    if (data.sync_mode !== undefined)
      heartbeatHost().applyServerSyncSettings(data);

    if (data.team_id !== undefined) {
      const currentConfig = heartbeatHost().readConfig();
      if (currentConfig && currentConfig.team_id !== data.team_id) {
        log(`Team ID updated from server: ${data.team_id}`);
        heartbeatHost().patchConfig({ team_id: data.team_id });
        const activeConfig = heartbeatHost().activeConfig();
        if (activeConfig) {
          activeConfig.team_id = data.team_id;
        }
      }
    }

    if (data.agent_default_params !== undefined) {
      const currentConfig = heartbeatHost().readConfig();
      const serverParams = data.agent_default_params;
      const localParams = currentConfig?.agent_default_params;
      if (JSON.stringify(serverParams) !== JSON.stringify(localParams)) {
        log(
          `Agent default params updated from server: ${JSON.stringify(serverParams)}`,
        );
        heartbeatHost().patchConfig({ agent_default_params: serverParams });
        const activeConfig = heartbeatHost().activeConfig();
        if (activeConfig) {
          activeConfig.agent_default_params = serverParams;
        }
      }
    }

    // ~/.claude/settings.json `model` mirrors the codecast default. A session's
    // `/model <x>` one-shot rewrites that file as a side effect; re-asserting
    // the pinned default here keeps the switch session-scoped in practice and
    // bare `claude` terminals on the model the user chose in codecast.
    if (data.default_models !== undefined) {
      try {
        const cause = {
          why: `codecast default model is ${data.default_models?.claude}`,
          automatic: true,
        };
        if (
          withHarnessCause(cause, () =>
            reconcileClaudeSettingsModel(data.default_models),
          )
        ) {
          log(
            `[DEFAULT-MODEL] settings.json model -> ${data.default_models?.claude} (codecast default)`,
          );
        }
      } catch (err) {
        log(
          `[DEFAULT-MODEL] settings.json reconcile failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  } catch (err) {
    log(`Heartbeat error: ${err instanceof Error ? err.message : String(err)}`);
  }
}
