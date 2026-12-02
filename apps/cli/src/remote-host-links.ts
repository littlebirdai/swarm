import {
  deviceId,
  isRemoteDevice,
  stableHostnameAsync,
} from "./remote/device.js";
import {
  hostForDevice,
  dialsWithoutWaking,
  dialRemoteHost,
  noteDialError,
  readHosts,
  toRemoteHost,
  reachableRemoteHost,
  sshReachable,
  type CloudHost,
} from "./browser/cloudHost.js";
import { type RemoteHost } from "./remote/session-move.js";

import * as fs from "fs";

import * as path from "path";
import { defaultConfigDir } from "./config/configDir.js";
import { getVersion } from "./update.js";

import { HeldConnections } from "./cloud/heldConnection.js";
import {
  AGENT_BRIDGE_REFUSED_EXIT,
  bridgeAddressStale,
  shouldRunBridge,
  agentBridgeArgs,
} from "./cloud/agentBridge.js";
import { spawn } from "./proc.js";
import {
  reachRefusal,
  REACH_TICK_MS,
  reachRemoveArgs,
  REACH_MOUNTED_LINE,
  type ReachStatus,
  type ReachState,
  writeReachStatus,
  type ReachFolder,
  reachHostRefusal,
  reachLaptopArgs,
} from "./cloud/reach.js";
import { log } from "./daemon-log.js";
import type { Config } from "./config/types.js";
import type { SyncService } from "./syncService.js";
import type { HostReportsDeps } from "./cloud/hostReports.js";

export type RemoteHostLinksHost = {
  syncService: () => SyncService | null;
  readConfig: () => Config | null;
  runCastCommand: HostReportsDeps["runCast"];
};

let boundHost: RemoteHostLinksHost | null = null;

export function bindRemoteHostLinks(host: RemoteHostLinksHost): void {
  boundHost = host;
}

export function remoteHostLinksHost(): RemoteHostLinksHost {
  if (!boundHost)
    throw new Error("remote host links used before the daemon bound them");
  return boundHost;
}

const CONFIG_DIR = defaultConfigDir();

let liveSyncJobsInstance:
  | import("./cloud/liveSyncJobs.js").LiveSyncJobs
  | null = null;
/** The one mirror job manager (cloud_live_sync), made on first use. */
export async function liveSyncJobs(): Promise<
  import("./cloud/liveSyncJobs.js").LiveSyncJobs
> {
  if (liveSyncJobsInstance) return liveSyncJobsInstance;
  const [{ LiveSyncJobs }, { readSyncScope }] = await Promise.all([
    import("./cloud/liveSyncJobs.js"),
    import("./cloud/syncScope.js"),
  ]);
  liveSyncJobsInstance = new LiveSyncJobs({
    report: async (conversationId, report) => {
      await remoteHostLinksHost()
        .syncService()
        ?.reportLocalMirror(conversationId, deviceId(), report);
    },
    activity: async (ids) =>
      remoteHostLinksHost().syncService()?.localMirrorActivity(ids) ?? [],
    hostFor: (hostDeviceId) => {
      const h = hostForDevice(hostDeviceId);
      return h?.address && dialsWithoutWaking(h) ? dialRemoteHost(h) : null;
    },
    hostFailed: (hostDeviceId, err) =>
      noteDialError(hostForDevice(hostDeviceId), err),
    scopeFor: (spec) => readSyncScope(spec.local_root),
    log,
    jobsFile: path.join(defaultConfigDir(), "live-syncs.json"),
  });
  return liveSyncJobsInstance;
}

let hostReportsInstance: import("./cloud/hostReports.js").HostReports | null =
  null;
/** The laptop's reports on the cloud hosts it manages, and the web's actions on them (cloud_host_action). */
export async function hostReports(): Promise<
  import("./cloud/hostReports.js").HostReports
> {
  if (hostReportsInstance) return hostReportsInstance;
  const { HostReports } = await import("./cloud/hostReports.js");
  hostReportsInstance = new HostReports({
    runCast: remoteHostLinksHost().runCastCommand,
    report: async (hostDeviceId, report) => {
      await remoteHostLinksHost()
        .syncService()
        ?.reportCloudHost(hostDeviceId, report);
    },
    hostIdForDevice: (hostDeviceId) => hostForDevice(hostDeviceId)?.id ?? null,
    log,
  });
  return hostReportsInstance;
}
export const HOST_REPORT_INTERVAL_MS = 15 * 60_000;
let hostReadinessReporter: import("./cloud/hostReadiness.js").HostReadinessReporter;
export async function hostReadinessNext(): Promise<
  import("@codecast/cloud-hosts/cloudHostReport").HostReadiness | undefined
> {
  try {
    if (!hostReadinessReporter)
      hostReadinessReporter = new (
        await import("./cloud/hostReadiness.js")
      ).HostReadinessReporter(CONFIG_DIR, getVersion());
    return hostReadinessReporter.next();
  } catch (err) {
    log(
      `[HOSTS] readiness read failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return undefined;
  }
}

// SSH agent bridge (cloud/agentBridge.ts): for every registry host the human
// turned forward-agent on, hold ONE dedicated ssh connection with agent
// forwarding, so processes on the box can sign with this laptop's keys. The
// registry is re-read every tick (a `--off` closes the bridge within a
// minute); the host is probed, never woken; a host that refuses forwarding
// (exit 3) is left alone until the toggle changes; other exits back off
// exponentially to five minutes (cloud/heldConnection.ts) so a broken bridge
// cannot keep a box awake; a bridge whose host changed address (a reboot)
// is closed so the next tick reopens it at the new one.
const AGENT_BRIDGE_CLOSE_GRACE_MS = 5_000;
const agentBridges = new HeldConnections({
  tag: "[AGENT-BRIDGE]",
  log: (m, level) => log(m, level),
  refusal: (code) =>
    code === AGENT_BRIDGE_REFUSED_EXIT
      ? "the host refused agent forwarding (sshd AllowAgentForwarding?) — not retried until forward-agent is toggled"
      : null,
  // EOF on stdin makes the remote `cat` exit and the symlink go; the kill is
  // the backstop for a connection that no longer delivers it.
  stop: (child) => {
    try {
      child.stdin?.end();
    } catch {
      /* already gone */
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* exited */
      }
    }, AGENT_BRIDGE_CLOSE_GRACE_MS);
    child.once("exit", () => clearTimeout(timer));
  },
});
let agentBridgeNoAgentLogged = false;
let agentBridgesInFlight = false;

export async function maintainAgentBridges(): Promise<void> {
  if (isRemoteDevice() || agentBridgesInFlight) return;
  agentBridgesInFlight = true;
  try {
    const hosts = readHosts();
    // Bridges to hosts that are no longer on, or no longer registered.
    for (const [hostId, b] of [...agentBridges.entries()]) {
      const h = hosts.find((x) => x.id === hostId);
      if (!h || h.forwardAgent !== true) {
        agentBridges.close(
          hostId,
          h ? "forward-agent is off" : "host was removed",
        );
        agentBridges.forget(hostId);
      } else if (
        h.address &&
        bridgeAddressStale(h, b.address, toRemoteHost(h).address)
      )
        agentBridges.close(
          hostId,
          `its address changed ${b.address} -> ${h.address}`,
        );
    }
    for (const h of hosts) {
      if (h.forwardAgent !== true) {
        agentBridges.forget(h.id);
        continue;
      }
      if (!h.address || !agentBridges.canOpen(h.id)) continue;
      const laptopAgent = process.env.SSH_AUTH_SOCK;
      if (!laptopAgent) {
        if (!agentBridgeNoAgentLogged) {
          log(
            `[AGENT-BRIDGE] forward-agent is on for ${h.id} but this daemon has no SSH_AUTH_SOCK — nothing to forward`,
          );
          agentBridgeNoAgentLogged = true;
        }
        continue;
      }
      const remote = await reachableRemoteHost(h, {
        toRemoteHost,
        sshReachable,
      });
      if (!shouldRunBridge(h, remote !== null, laptopAgent) || !remote)
        continue;
      const child = spawn("ssh", agentBridgeArgs(remote), {
        stdio: ["pipe", "ignore", "pipe"],
        env: process.env,
      });
      agentBridges.hold(h.id, `bridge to ${h.id}`, remote.address, child);
      log(
        `[AGENT-BRIDGE] bridge to ${h.id} (${h.address}) is up — this laptop's ssh-agent is usable there until forward-agent --off`,
      );
    }
  } catch (err) {
    log(
      `[AGENT-BRIDGE] maintenance failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    agentBridgesInFlight = false;
  }
}

// Reached folders (cloud/reach.ts): for every folder the human approved for a
// host with `cast hosts reach`, hold ONE ssh connection that serves it to the
// host's sshfs from a sandboxed sftp-server here, so the host reads and edits
// this laptop's files in place. Same rules as the bridge: the host is probed,
// never woken; a refusal (no sshfs, a mountpoint holding files) waits for the
// human to act; other exits back off. The connection key carries everything
// whose change must remount (the approval's time, read-only, the watchdog
// version a provision bumps), so re-approving or provisioning retries at once.
// State lands in reach-status.json for `cast hosts reach`.
const REACH_CLOSE_GRACE_MS = 3_000;
export const reaches = new HeldConnections({
  tag: "[REACH]",
  log: (m, level) => log(m, level),
  refusal: (code, key) => {
    const [hostId, folder] = key.split("\0");
    return reachRefusal(code, hostId!, folder!);
  },
  // The laptop script leads its own process group: sftp-server, ssh and the
  // fifo's shell end together, and the host's sshfs reads EOF and unmounts.
  stop: (child) => {
    const pid = child.pid;
    if (!pid) return;
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      /* gone */
    }
    const timer = setTimeout(() => {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        /* gone */
      }
    }, REACH_CLOSE_GRACE_MS);
    child.once("exit", () => clearTimeout(timer));
  },
  firstWaitMs: REACH_TICK_MS,
  onExit: (key, info) => {
    const [hostId, folder] = key.split("\0");
    if (info.closedOnPurpose) {
      // Turned off (not re-approved in another mode): take the mountpoint and
      // its "comes back" note off the host, now that sshfs has let go of it.
      const host = readHosts().find((h) => h.id === hostId);
      if (
        host?.address &&
        !host.reach?.some((f) => f.path === folder) &&
        dialsWithoutWaking(host)
      ) {
        spawn("ssh", reachRemoveArgs(toRemoteHost(host), folder!), {
          stdio: "ignore",
          env: process.env,
        }).on("error", (err) =>
          log(`[REACH] could not clear ${folder} on ${hostId}: ${err.message}`),
        );
      }
      return;
    }
    setReachState(
      hostId!,
      folder!,
      info.refused ? "refused" : "waiting",
      info.refused ??
        (info.stderr
          .trim()
          .split("\n")
          .filter((l) => !l.includes(REACH_MOUNTED_LINE))
          .pop() ||
          undefined),
    );
    flushReachStatus();
  },
});
const reachStatusNow: ReachStatus = { updatedAt: 0, hosts: {} };
let reachInFlight = false;

function setReachState(
  hostId: string,
  folder: string,
  state: ReachState,
  detail?: string,
): void {
  const host = (reachStatusNow.hosts[hostId] ??= {});
  const cur = host[folder];
  if (cur && cur.state === state && cur.detail === detail) return;
  host[folder] = {
    state,
    ...(detail ? { detail } : {}),
    since: cur?.state === state ? cur.since : Date.now(),
  };
}

function flushReachStatus(): void {
  reachStatusNow.updatedAt = Date.now();
  try {
    writeReachStatus(reachStatusNow);
  } catch (err) {
    log(
      `[REACH] status write failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export async function maintainReach(): Promise<void> {
  if (isRemoteDevice() || reachInFlight || process.platform !== "darwin")
    return;
  reachInFlight = true;
  try {
    const hosts = readHosts();
    const wanted = new Map<string, { host: CloudHost; folder: ReachFolder }>();
    for (const host of hosts)
      for (const folder of host.reach ?? []) {
        wanted.set(
          [
            host.id,
            folder.path,
            folder.addedAt,
            folder.readOnly ? "ro" : "rw",
            host.watchdogVersion ?? 0,
          ].join("\0"),
          { host, folder },
        );
      }
    for (const [key, c] of [...reaches.entries()]) {
      const w = wanted.get(key);
      if (!w) {
        reaches.close(key, "no longer approved");
        reaches.forget(key);
        continue;
      }
      if (
        w.host.address &&
        bridgeAddressStale(w.host, c.address, toRemoteHost(w.host).address)
      )
        reaches.close(
          key,
          `its address changed ${c.address} -> ${w.host.address}`,
        );
    }
    // The status lists exactly what is approved now.
    for (const hostId of Object.keys(reachStatusNow.hosts)) {
      const keep =
        hosts.find((h) => h.id === hostId)?.reach?.map((f) => f.path) ?? [];
      for (const folder of Object.keys(reachStatusNow.hosts[hostId]!))
        if (!keep.includes(folder))
          delete reachStatusNow.hosts[hostId]![folder];
      if (!keep.length) delete reachStatusNow.hosts[hostId];
    }
    if (!wanted.size) {
      flushReachStatus();
      return;
    }
    const laptopName = await stableHostnameAsync().catch(() => "the laptop");
    const reachable = new Map<string, RemoteHost | null>();
    for (const [key, { host, folder }] of wanted) {
      if (reaches.get(key)) continue;
      const refused = reaches.refusedReason(key);
      if (refused) {
        setReachState(host.id, folder.path, "refused", refused);
        continue;
      }
      const hostRefusal = reachHostRefusal(host);
      if (hostRefusal) {
        setReachState(host.id, folder.path, "refused", hostRefusal);
        continue;
      }
      let real: string;
      try {
        real = fs.realpathSync(folder.path);
      } catch {
        setReachState(host.id, folder.path, "missing");
        continue;
      }
      if (!reaches.canOpen(key)) {
        const until = reaches.backoffUntil(key);
        setReachState(
          host.id,
          folder.path,
          "waiting",
          until
            ? `next try in ${Math.max(1, Math.round((until - Date.now()) / 1000))}s`
            : undefined,
        );
        continue;
      }
      if (!reachable.has(host.id))
        reachable.set(
          host.id,
          host.address
            ? await reachableRemoteHost(host, { toRemoteHost, sshReachable })
            : null,
        );
      const remote = reachable.get(host.id);
      if (!remote) {
        setReachState(host.id, folder.path, "unreachable");
        continue;
      }
      const child = spawn(
        "bash",
        reachLaptopArgs(remote, folder, real, laptopName),
        {
          detached: true,
          stdio: ["ignore", "ignore", "pipe"],
          env: process.env,
        },
      );
      reaches.hold(
        key,
        `reach of ${folder.path} on ${host.id}`,
        remote.address,
        child,
      );
      setReachState(host.id, folder.path, "connecting");
      child.stderr?.on("data", (d: Buffer) => {
        if (
          !d.toString().includes(REACH_MOUNTED_LINE) ||
          reaches.get(key)?.child !== child
        )
          return;
        setReachState(host.id, folder.path, "mounted");
        flushReachStatus();
        log(
          `[REACH] ${folder.path} is mounted on ${host.id}${folder.readOnly ? " (read-only)" : ""}`,
        );
      });
    }
    flushReachStatus();
  } catch (err) {
    log(
      `[REACH] maintenance failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    reachInFlight = false;
  }
}
