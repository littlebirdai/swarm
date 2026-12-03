import { workerHealthFields } from "@codecast/machines/worker-health";
import * as fs from "fs";
import * as path from "path";
import { execFileAsync as _execFileAsync, spawn } from "./proc.js";
import {
  daemonLauncherMatchesCommand,
  daemonTickStale,
  watchdogKillVerdict,
  DAEMON_HEARTBEAT_STALE_MS,
  DAEMON_LAUNCHER_FILENAME,
  EXIT_DO_NOT_RESTART,
  WATCHDOG_PASS_STAMP_FILENAME,
  WATCHDOG_LOG_FILENAME,
} from "./supervision.js";
import {
  peekHangMarker,
  readWedgedPassStamp,
  writeWedgedPassStamp,
  clearWedgedPassStamp,
  writeWatchdogKillMarker,
  noRestartReason,
} from "./daemonMarkers.js";
import { getVersion, performUpdate } from "./update.js";
import { isManagedInstall } from "./managedInstall.js";
import { resolveSiteUrl } from "./config/types.js";
import { defaultConfigDir } from "./config/configDir.js";
import { watchdogHost } from "./watchdog-host.js";
import { compareVersions } from "./daemon-version-check.js";

const CONFIG_DIR = defaultConfigDir();
const platform = process.platform;

export async function runWatchdog(): Promise<void> {
  const config = watchdogHost().readConfig();
  if (!config?.auth_token || !config?.convex_url) {
    process.exit(0);
  }

  const siteUrl = resolveSiteUrl(config);
  const version = getVersion();
  // The watchdog's own lines go to its own file, never daemon.log: daemon.log's
  // mtime is the busy-grace evidence that the DAEMON ran JS, and a pass that
  // wrote there refreshed the very stamp its next pass judged by.
  const logLine = (msg: string) => {
    try {
      fs.appendFileSync(
        path.join(CONFIG_DIR, WATCHDOG_LOG_FILENAME),
        `[${new Date().toISOString()}] [watchdog] ${msg}\n`,
      );
    } catch {}
  };
  const daemonPlist = path.join(
    process.env.HOME || "",
    "Library",
    "LaunchAgents",
    `${watchdogHost().DAEMON_LAUNCHD_LABEL()}.plist`,
  );
  const supervised = platform === "darwin" && fs.existsSync(daemonPlist);
  const { executablePath, args } = watchdogHost().getDaemonExecInfo();
  const launcher = supervised
    ? await fs.promises
        .readFile(path.join(CONFIG_DIR, DAEMON_LAUNCHER_FILENAME), "utf-8")
        .catch(() => "")
    : "";
  const mayUpgradeDaemon =
    !supervised || daemonLauncherMatchesCommand(launcher, executablePath, args);

  // 1. Report crash loop info if crash file exists
  if (fs.existsSync(watchdogHost().CRASH_FILE())) {
    try {
      const crashes = JSON.parse(
        fs.readFileSync(watchdogHost().CRASH_FILE(), "utf-8"),
      );
      if (crashes.count > 3) {
        await fetch(`${siteUrl}/cli/log`, {
          method: "POST",
          signal: AbortSignal.timeout(10_000),
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            api_token: config.auth_token,
            level: "error",
            message: `CRASH LOOP: ${crashes.count} crashes since ${new Date(crashes.firstCrash).toISOString()}, watchdog reporting`,
            metadata: { error_code: "crash_loop" },
            cli_version: version,
            platform: process.platform,
          }),
        }).catch(() => {});
      }
    } catch {}
  }

  // 2. Check if daemon is alive (process exists AND event loop is responsive)
  let daemonAlive = false;
  let daemonPid = 0;
  if (fs.existsSync(watchdogHost().PID_FILE())) {
    try {
      daemonPid = parseInt(
        fs.readFileSync(watchdogHost().PID_FILE(), "utf-8").trim(),
        10,
      );
      if (daemonPid > 0) {
        process.kill(daemonPid, 0);
        daemonAlive = true;
      }
    } catch {
      daemonAlive = false;
    }
  }

  const sendWatchdogLog = async (level: string, message: string) => {
    await fetch(`${siteUrl}/cli/log`, {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_token: config.auth_token,
        level,
        message,
        cli_version: `${version}-watchdog`,
        platform: process.platform,
      }),
    }).catch(() => {});
  };

  // 2b. If process is alive, check if event loop is actually responsive.
  // The tick freezes during system sleep exactly like a wedged loop, and this
  // pass usually runs before the woken daemon's 30s stamp interval fires — so a
  // stale tick only counts when our OWN start-to-start gap shows we've been
  // continuously awake (see daemonTickStale). Killing on tick age alone SIGKILLed
  // a healthy daemon on nearly every wake of a napping laptop.
  const passStampPath = path.join(CONFIG_DIR, WATCHDOG_PASS_STAMP_FILENAME);
  const passNow = Date.now();
  let prevPass = 0;
  try {
    prevPass =
      parseInt(fs.readFileSync(passStampPath, "utf-8").trim(), 10) || 0;
  } catch {}
  try {
    fs.writeFileSync(passStampPath, String(passNow));
  } catch {}
  const passGap = prevPass > 0 ? passNow - prevPass : null;
  // A wedged verdict on ONE pass only arms; the kill needs the next pass to
  // agree and the hang marker to show no self recovery in between (see
  // watchdogKillVerdict in supervision.ts for why: three recorded stalls of 50
  // to 138s that all resumed on their own). Any pass that is not wedged clears
  // the arm, which is what keeps a sleep wake from ever counting as one of the two.
  if (daemonAlive && daemonPid > 0) {
    try {
      const state = watchdogHost().readDaemonState();
      const lastTick = state.lastHeartbeatTick || state.lastWatchdogCheck || 0;
      const staleness = passNow - lastTick;
      let logAgeMs: number | null = null;
      let wedged = false;
      if (lastTick > 0 && staleness > DAEMON_HEARTBEAT_STALE_MS) {
        try {
          logAgeMs =
            passNow - fs.statSync(path.join(CONFIG_DIR, "daemon.log")).mtimeMs;
        } catch {}
        wedged = daemonTickStale(staleness, passGap, logAgeMs);
      }
      const verdict = watchdogKillVerdict({
        wedged,
        pid: daemonPid,
        tick: lastTick,
        now: passNow,
        armed: readWedgedPassStamp(CONFIG_DIR),
        marker: peekHangMarker(CONFIG_DIR),
      });
      if (verdict.action === "kill") {
        clearWedgedPassStamp(CONFIG_DIR);
        writeWatchdogKillMarker(
          {
            pid: daemonPid,
            unresponsiveMs: staleness,
            rule: verdict.rule,
            now: passNow,
          },
          CONFIG_DIR,
        );
        logLine(
          `Daemon PID ${daemonPid} is alive but event loop frozen for ${Math.round(staleness / 1000)}s: ${verdict.rule} (${verdict.reason}), killing`,
        );
        await sendWatchdogLog(
          "warn",
          `[LIFECYCLE] watchdog_kill: pid=${daemonPid} frozen=${Math.round(staleness / 1000)}s rule="${verdict.rule}" ${verdict.reason}`,
        );
        try {
          process.kill(daemonPid, 9);
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 1000));
        daemonAlive = false;
      } else if (verdict.action === "arm") {
        writeWedgedPassStamp(verdict.stamp, CONFIG_DIR);
        logLine(
          `Daemon PID ${daemonPid} tick stale ${Math.round(staleness / 1000)}s: ${verdict.reason}`,
        );
      } else {
        clearWedgedPassStamp(CONFIG_DIR);
        if (lastTick > 0 && staleness > DAEMON_HEARTBEAT_STALE_MS) {
          if (logAgeMs !== null && logAgeMs <= DAEMON_HEARTBEAT_STALE_MS) {
            logLine(
              `Daemon tick stale ${Math.round(staleness / 1000)}s but daemon.log written ${Math.round(logAgeMs / 1000)}s ago — busy, not wedged`,
            );
          } else {
            logLine(
              `Daemon tick stale ${Math.round(staleness / 1000)}s but watchdog pass gap ${passGap === null ? "unknown" : Math.round(passGap / 1000) + "s"} implies system sleep — deferring one cycle`,
            );
          }
        }
      }
    } catch {}
  } else {
    // No live daemon means no stall to count; a stale arm must not carry over
    // to the pid that replaces it.
    clearWedgedPassStamp(CONFIG_DIR);
  }

  // 3. Send heartbeat (keeps server aware even if daemon is dead)
  let commands: Array<{ id: string; command: string }> = [];
  let minCliVersion: string | undefined;
  try {
    const workerState = watchdogHost().readDaemonState({ fresh: true });
    const response = await fetch(`${siteUrl}/cli/heartbeat`, {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_token: config.auth_token,
        version: daemonAlive ? version : `${version}-watchdog`,
        platform: process.platform,
        pid: 0,
        autostart_enabled: true,
        ...workerHealthFields(
          workerState.workerPoolHealth,
          workerState.probeHealth,
        ),
      }),
    });
    if (response.ok) {
      const data = await response.json();
      commands = data.commands || [];
      minCliVersion = data.min_cli_version;
    }
  } catch {}

  // 3b. Check min_cli_version -- if daemon binary is outdated, update it
  // This catches cases where the daemon's own checkForForcedUpdate failed or killed the daemon
  if (
    mayUpgradeDaemon &&
    minCliVersion &&
    compareVersions(version, minCliVersion) < 0 &&
    (config.auto_update === false || isManagedInstall())
  ) {
    logLine(
      `Binary outdated: current=${version} min=${minCliVersion}; ${isManagedInstall() ? "managed install, the MDM ships updates" : "automatic update is off"}, leaving it`,
    );
  } else if (
    mayUpgradeDaemon &&
    minCliVersion &&
    compareVersions(version, minCliVersion) < 0
  ) {
    logLine(
      `Binary outdated: current=${version} min=${minCliVersion}, updating...`,
    );
    await sendWatchdogLog(
      "info",
      `[LIFECYCLE] watchdog_update_start: current=${version} min=${minCliVersion}`,
    );
    const result = await performUpdate();
    if (result.success) {
      logLine("Watchdog update successful");
      await sendWatchdogLog(
        "info",
        `[LIFECYCLE] watchdog_update_complete: ${version} -> ${minCliVersion}`,
      );
      watchdogHost().clearCrashCount();
      // Kill the running daemon so it restarts with the new binary
      if (daemonAlive && daemonPid > 0) {
        logLine(`Killing outdated daemon PID ${daemonPid}`);
        try {
          process.kill(daemonPid, 15);
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 2000));
        daemonAlive = false;
      }
    } else {
      logLine(`Watchdog update failed: ${result.error}`);
      await sendWatchdogLog(
        "warn",
        `[LIFECYCLE] watchdog_update_failed: current=${version} target>=${minCliVersion} error=${result.error}`,
      );
    }
  }

  // 3c. If daemon is alive but running an older version than the binary, kill it
  if (mayUpgradeDaemon && daemonAlive && daemonPid > 0) {
    try {
      const state = watchdogHost().readDaemonState();
      const daemonVersion = state.runtimeVersion;
      // If runtimeVersion is missing, daemon predates this field -- assume outdated if min_cli_version is set
      const needsKill = daemonVersion
        ? compareVersions(daemonVersion, version) < 0
        : !!(minCliVersion && compareVersions(version, minCliVersion) >= 0);
      if (needsKill) {
        logLine(
          `Daemon running v${daemonVersion || "unknown"} but binary is v${version}, killing to upgrade`,
        );
        await sendWatchdogLog(
          "info",
          `[LIFECYCLE] watchdog_version_mismatch: daemon=${daemonVersion || "unknown"} binary=${version}, killing`,
        );
        try {
          process.kill(daemonPid, 15);
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 2000));
        daemonAlive = false;
      }
    } catch {}
  }

  // 4. If daemon is dead, restart it — unless it declared its own exit terminal.
  // The shell watchdog makes the same check before kickstart; this is the same
  // rule for the compiled pass, which is what actually spawns the daemon in a
  // binary install (supervision.ts EXIT_DO_NOT_RESTART).
  const blockedReason = !daemonAlive ? noRestartReason(CONFIG_DIR) : null;
  if (blockedReason) {
    logLine(
      `Daemon exited ${EXIT_DO_NOT_RESTART} (do not restart): ${blockedReason} — fix it and run 'cast start'`,
    );
    return;
  }
  if (!daemonAlive) {
    logLine("Daemon not running, restarting...");

    if (supervised) {
      const domain = `gui/${process.getuid!()}`;
      const job = await watchdogHost().readLaunchdDaemonJobAsync();
      if (!job.loaded) {
        await _execFileAsync("launchctl", ["bootstrap", domain, daemonPlist], {
          timeout: 5000,
        });
      }
      await _execFileAsync(
        "launchctl",
        ["kickstart", `${domain}/${watchdogHost().DAEMON_LAUNCHD_LABEL()}`],
        { timeout: 5000 },
      );
      return;
    }

    // Handle force_update before restart so daemon starts with new binary
    const updateCmd = commands.find((c) => c.command === "force_update");
    if (updateCmd) {
      logLine("Force update pending, updating before restart...");
      const result = await performUpdate();
      // Report result
      await fetch(`${siteUrl}/cli/command-result`, {
        method: "POST",
        signal: AbortSignal.timeout(10_000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          api_token: config.auth_token,
          command_id: updateCmd.id,
          result: result.success ? "Updated by watchdog" : undefined,
          error: result.success
            ? undefined
            : `Watchdog update failed: ${result.error}`,
        }),
      }).catch(() => {});
      if (result.success) {
        logLine("Update successful");
        watchdogHost().clearCrashCount();
      }
      commands = commands.filter((c) => c.id !== updateCmd.id);
    }

    // Mark remaining commands as executed (daemon will get fresh ones on reconnect)
    for (const cmd of commands) {
      await fetch(`${siteUrl}/cli/command-result`, {
        method: "POST",
        signal: AbortSignal.timeout(10_000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          api_token: config.auth_token,
          command_id: cmd.id,
          result: `Handled by watchdog (daemon was dead): restarting`,
        }),
      }).catch(() => {});
    }

    // Spawn daemon
    watchdogHost().clearCrashCount();
    try {
      const child = spawn(executablePath, args, {
        detached: true,
        stdio: "ignore",
        env: { ...process.env, CODECAST_RESTART: "1" },
      });
      child.unref();
      logLine("Daemon restarted");
    } catch (err) {
      logLine(`Failed to restart daemon: ${err}`);
    }
  } else if (commands.some((c) => c.command === "force_update")) {
    // Daemon is alive but has pending force_update -- it should handle it via subscription
    // But if it hasn't within reasonable time, the watchdog can nudge by sending SIGUSR1
    logLine(
      "Daemon alive with pending force_update, daemon should handle via subscription",
    );
  }
}
