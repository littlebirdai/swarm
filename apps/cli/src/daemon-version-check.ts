import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { execFileAsync as _execFileAsync } from "./proc.js";
import { isRemoteDevice } from "./remote/device.js";
import { runTreesInUseVia } from "./worktreeGc.js";
import { DAEMON_BUILD_ID } from "./daemonBuildId.js";
import {
  decideSourceRestart,
  type SourceRestartState,
} from "./sourceRestart.js";
import { sweepHostDisk } from "./hostDiskSweep.js";
import { diskFullHold, freeDiskShare } from "./diskFull.js";
import {
  BUILD_ID_RE,
  BUILD_ID_VALUE_RE,
  daemonBuildUnchanged,
} from "./daemonBuildGate.js";
import { SyncService } from "./syncService.js";
import { getVersion, performUpdate, isDevMode } from "./update.js";
import { isManagedInstall } from "./managedInstall.js";
import { enumerateLocalRootsAsync } from "./projectRoots.js";
import { BOOT_LOAD_RATIO_CAUTIOUS } from "./bootPacing.js";
import { processExecutionHasWorkInFlight } from "./execution/index.js";
import { defaultConfigDir } from "./config/configDir.js";
import { log, logError } from "./daemon-log.js";
import { watchdogHost } from "./watchdog-host.js";

const CONFIG_DIR = defaultConfigDir();

export function compareVersions(a: string, b: string): number {
  const partsA = a.split(".").map(Number);
  const partsB = b.split(".").map(Number);
  for (let i = 0; i < Math.max(partsA.length, partsB.length); i++) {
    const numA = partsA[i] || 0;
    const numB = partsB[i] || 0;
    if (numA > numB) return 1;
    if (numA < numB) return -1;
  }
  return 0;
}

let forcedUpdateDeclinedFor: string | null = null;

export async function checkForForcedUpdate(
  syncService: SyncService,
): Promise<boolean> {
  try {
    const minVersion = await syncService.getMinCliVersion();
    if (!minVersion) return false;

    const currentVersion = getVersion();
    if (compareVersions(currentVersion, minVersion) < 0) {
      // The user turned automatic updates off: the device page shows that an
      // update is required, and the update waits for someone to ask for it.
      // A managed install (Codecast.pkg) waits for the MDM to ship a newer pkg.
      if (
        watchdogHost().readConfig()?.auto_update === false ||
        isManagedInstall()
      ) {
        if (forcedUpdateDeclinedFor !== minVersion) {
          log(
            `[UPDATE] v${currentVersion} is below the minimum v${minVersion}; ${isManagedInstall() ? "installed by the organization's MDM, so waiting for a newer Codecast.pkg" : "automatic update is off, so waiting for a manual update"}`,
          );
          forcedUpdateDeclinedFor = minVersion;
        }
        return false;
      }
      watchdogHost().logLifecycle(
        "forced_update_start",
        `current=${currentVersion} min=${minVersion}`,
      );
      await watchdogHost().flushRemoteLogs();
      const result = await performUpdate();
      if (result.success) {
        watchdogHost().logLifecycle(
          "forced_update_complete",
          `Binary replaced from v${currentVersion}, target>=${minVersion}`,
        );
        await watchdogHost().flushRemoteLogs();
        watchdogHost().restartDaemonProcess(`forced update to >=${minVersion}`);
      } else {
        watchdogHost().logLifecycle(
          "forced_update_failed",
          `current=${currentVersion} target>=${minVersion} error=${result.error}`,
        );
        await watchdogHost().flushRemoteLogs();
      }
      return false;
    }
    return false;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    logError(
      `Forced update check failed`,
      err instanceof Error ? err : undefined,
    );
    return false;
  }
}

async function readDiskBuildId(): Promise<string | null> {
  for (const name of ["daemonBuildId.ts", "daemonBuildId.js"]) {
    try {
      const content = await fs.promises.readFile(
        path.join(__dirname, name),
        "utf-8",
      );
      const match = content.match(BUILD_ID_RE);
      if (match) return match[1];
    } catch {}
  }
  return null;
}

// A cloud host keeps its own disk (hostDiskSweep.ts): every few hours, and
// sooner when it runs short.
const HOST_SWEEP_INTERVAL_MS = 6 * 3600_000;

const HOST_SWEEP_LOW_DISK_SPACING_MS = 30 * 60_000;

const HOST_SWEEP_LOW_DISK_SHARE = 0.15;

let lastHostSweepAt = 0;

let hostSweepInFlight = false;

export async function sweepHostDiskIfDue(): Promise<void> {
  const syncServiceRef = watchdogHost().syncServiceRef();
  if (!isRemoteDevice() || hostSweepInFlight || !syncServiceRef) return;
  const workDir = path.join(process.env.HOME || "", "work");
  const free = freeDiskShare(process.env.HOME || "/");
  const sinceLast = Date.now() - lastHostSweepAt;
  // A run that failed on the full disk (diskFull.ts) holds the machine's line runs until the sweep frees room.
  const low =
    (free !== null && free < HOST_SWEEP_LOW_DISK_SHARE) ||
    diskFullHold(process.env.HOME || "/") !== null;
  if (
    sinceLast < (low ? HOST_SWEEP_LOW_DISK_SPACING_MS : HOST_SWEEP_INTERVAL_MS)
  )
    return;
  hostSweepInFlight = true;
  lastHostSweepAt = Date.now();
  try {
    const rows = await syncServiceRef.liveSessionsOnThisDevice();
    const inUsePaths = rows
      .flatMap((r) => [r.project_path, r.cloud_checkout_path])
      .filter((p): p is string => !!p);
    const r = await sweepHostDisk({
      workDir,
      checkouts: await enumerateLocalRootsAsync(process.env.HOME || ""),
      inUsePaths,
      runTreesInUse: runTreesInUseVia(watchdogHost().liveWorkflowRunIds),
      log,
    });
    log(
      `[DISK] sweep${low && free !== null ? ` (disk ${Math.round((1 - free) * 100)}% full)` : ""}: released ${r.released.length}, kept ${r.kept.length}${
        r.kept.length
          ? ` (${r.kept
              .slice(0, 5)
              .map((k) => `${path.basename(k.path)}: ${k.reason}`)
              .join("; ")})`
          : ""
      }`,
    );
  } catch (err) {
    log(
      `[DISK] sweep failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    hostSweepInFlight = false;
  }
}

// Source mode: restart onto the source when the daemon's own code changes
// (sourceRestart.ts). The id comes from a child process so hashing the import
// closure never blocks this loop.
const SOURCE_RESTART_FILE = path.join(CONFIG_DIR, "source-restart.json");

const CLI_ROOT = path.resolve(__dirname, "..");

let sourceRestartState: SourceRestartState | null = null;

let sourceCheckInFlight = false;

async function sourceBuildIdOnDisk(): Promise<string | null> {
  const { stdout } = await _execFileAsync(
    process.execPath,
    [path.join(CLI_ROOT, "scripts", "stamp-daemon-build-id.ts"), "--print"],
    { timeout: 120_000 },
  );
  const id = String(stdout).trim();
  return BUILD_ID_VALUE_RE.test(id) ? id : null;
}

export async function checkSourceChanged(): Promise<void> {
  if (
    !isDevMode() ||
    sourceCheckInFlight ||
    !fs.existsSync(path.join(CLI_ROOT, "scripts", "stamp-daemon-build-id.ts"))
  )
    return;
  sourceCheckInFlight = true;
  try {
    const observed = await sourceBuildIdOnDisk();
    if (!observed) return;
    if (!sourceRestartState) {
      let lastRestartAt: number | undefined;
      try {
        lastRestartAt = JSON.parse(
          fs.readFileSync(SOURCE_RESTART_FILE, "utf-8"),
        ).lastRestartAt;
      } catch {}
      sourceRestartState = {
        bootId: observed,
        ...(typeof lastRestartAt === "number" ? { lastRestartAt } : {}),
      };
      log(
        `[SOURCE] running daemon source ${observed}; restarts onto changes once they hold still`,
      );
      return;
    }
    const overloaded =
      os.loadavg()[0] / Math.max(1, os.cpus().length) >=
      BOOT_LOAD_RATIO_CAUTIOUS;
    const next = decideSourceRestart(
      sourceRestartState,
      observed,
      Date.now(),
      overloaded,
    );
    if (
      next.state.pendingId !== sourceRestartState.pendingId &&
      next.state.pendingId
    )
      log(
        `[SOURCE] daemon code changed on disk (${sourceRestartState.bootId} -> ${next.state.pendingId}); restarting once it holds still`,
      );
    sourceRestartState = next.state;
    if (!next.restart || processExecutionHasWorkInFlight()) return;
    // A tree mid-edit can fail to load; never restart into code that does not build.
    const out = fs.mkdtempSync(path.join(CONFIG_DIR, "tmp-daemon-check-"));
    try {
      await _execFileAsync(
        process.execPath,
        [
          "build",
          path.join(CLI_ROOT, "src", "daemon.ts"),
          "--target=bun",
          "--outdir",
          out,
        ],
        { cwd: CLI_ROOT, timeout: 300_000 },
      );
    } catch (err) {
      log(
        `[SOURCE] not restarting onto ${observed}: it does not build (${(err instanceof Error ? err.message : String(err)).slice(0, 300)})`,
      );
      sourceRestartState = { ...sourceRestartState, pendingSince: Date.now() };
      return;
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
    try {
      fs.writeFileSync(
        SOURCE_RESTART_FILE,
        JSON.stringify({ lastRestartAt: Date.now(), to: observed }),
        { mode: 0o600 },
      );
    } catch {}
    if (processExecutionHasWorkInFlight()) return;
    watchdogHost().logLifecycle(
      "source_change_restart",
      `${sourceRestartState.bootId} -> ${observed}`,
    );
    await watchdogHost()
      .flushRemoteLogs()
      .catch(() => {});
    watchdogHost().restartDaemonProcess(
      `daemon source changed (${sourceRestartState.bootId} -> ${observed})`,
    );
  } catch (err) {
    log(
      `[SOURCE] source check failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    sourceCheckInFlight = false;
  }
}

// The disk version this daemon has already stood down for. Logged once, not
// once every five minutes.
let vetoedDiskVersion: string | null = null;

export async function checkDiskVersionMismatch(): Promise<void> {
  try {
    const pkg = JSON.parse(
      await fs.promises.readFile(
        path.join(__dirname, "../package.json"),
        "utf-8",
      ),
    );
    if (
      pkg.name !== "@codecast/cli" ||
      typeof pkg.version !== "string" ||
      !/^\d+\.\d+\.\d+$/.test(pkg.version)
    )
      return;
    const diskVersion = pkg.version;
    if (processExecutionHasWorkInFlight()) return;
    if (diskVersion !== watchdogHost().daemonVersion()) {
      // A version bump that did not touch daemon code is not worth a restart:
      // this daemon may hold hundreds of live panes. Read the build id stamped
      // beside the code on disk and stand down when it matches what we run.
      // Unknown id (an older tree, an unreadable file) keeps the old behavior.
      const diskBuildId = await readDiskBuildId();
      if (daemonBuildUnchanged(DAEMON_BUILD_ID, diskBuildId)) {
        // This check runs every 5 minutes and the veto is a steady state, so
        // say it once per disk version. Repeating it forever would bury the
        // freeze and delivery evidence operators read this file for.
        if (vetoedDiskVersion !== diskVersion) {
          vetoedDiskVersion = diskVersion;
          log(
            `Disk version mismatch: running=${watchdogHost().daemonVersion()} disk=${diskVersion}, but the daemon build id is unchanged (${DAEMON_BUILD_ID}), not restarting`,
          );
        }
        return;
      }
      log(
        `Disk version mismatch: running=${watchdogHost().daemonVersion()} disk=${diskVersion}, restarting`,
      );
      watchdogHost().logLifecycle(
        "version_mismatch_restart",
        `${watchdogHost().daemonVersion()} -> ${diskVersion}`,
      );
      watchdogHost()
        .flushRemoteLogs()
        .then(() =>
          watchdogHost().restartDaemonProcess("disk version mismatch"),
        )
        .catch(() =>
          watchdogHost().restartDaemonProcess("disk version mismatch"),
        );
    }
  } catch {}
}
