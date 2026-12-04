import { deviceId, isRemoteDevice } from "./remote/device.js";
import { hostForDevice, reachableRemoteHosts } from "./browser/cloudHost.js";
import {
  type RemoteHost,
  listScalewayHosts,
  readPushableCredentialAsync,
  copyCredentialToRemoteAsync,
  copyProviderKeysToRemoteAsync,
  remoteHome,
  copyAgentAuthToRemoteAsync,
} from "./remote/session-move.js";
import { createHash } from "node:crypto";
import * as fs from "fs";
import { providerKeyStorePath } from "./providerKeyStore.js";

import { defaultConfigDir } from "./config/configDir.js";

import {
  laptopHome,
  primeGhToken,
  agentAuthPushGroups,
  collectAgentAuthBundle,
  assertNoLaptopPaths,
  bundleHash,
  planAgentAuthPush,
  agentAuthHostKey,
  keptLoginNote,
  describeBundle,
} from "./remote/agentAuth.js";

import { log } from "./daemon-log.js";

import { remoteHostLinksHost, hostReports } from "./remote-host-links.js";

const CONFIG_DIR = defaultConfigDir();

// Remote credential refresh: the remote Mac's claude runs on a COPY of this
// machine's credential and cannot /login itself. The copy is pushed at move
// time, but between moves it expires and every session on the remote starts
// answering 401. This machine's credential stays fresh (CC self-refreshes
// locally), so push it whenever a remote host is registered: a fast tick that
// pushes only when the blob CHANGED (a /login, an account switch, CC's own
// self-refresh — propagates within ~a minute), plus a slow forced push as the
// safety net against remote-side drift the hash can't see.
// One-way by design: the laptop is canonical — the remote must never refresh
// itself, or its rotated refresh token would invalidate the local one.
// copyCredentialToRemoteAsync only ships a blob with a LIVE access token, so a
// logged-out stub or expired credential skips instead of replicating the
// outage to the remote (which cannot /login itself); the fast tick then
// delivers the healthy blob within a minute of the local login recovering.
export const REMOTE_CRED_REFRESH_INTERVAL_MS = 30 * 60 * 1000;
export const REMOTE_CRED_CHANGE_TICK_MS = 60 * 1000;
let remoteCredPushInFlight = false;
let lastPushedCredHash: string | null = null;
let lastCredSkipReason: string | null = null;

/**
 * Every transfer host worth pushing to right now: the Scaleway Macs plus any
 * cloud (AWS) box that is actually AWAKE. Reachability is a TCP probe of port
 * 22, never an AWS call and never a wake — a box that put itself to sleep must
 * not be booted (and billed) just to receive a credential it will re-receive
 * at the next move anyway (refreshRemoteCredential runs at move time, and
 * provisioning pushes one too).
 */
// One wake per device at a time, and one "no registry entry" line per device
// rather than one per beat: the stamp stays set until the host's own beat
// clears it, so every 30s beat would otherwise repeat the same story.
const cloudWakeInFlight = new Set<string>();
const cloudWakeUnknownLogged = new Set<string>();
export async function wakeCloudDevice(
  deviceId: string,
  label?: string,
): Promise<void> {
  if (isRemoteDevice() || cloudWakeInFlight.has(deviceId)) return;
  const host = hostForDevice(deviceId);
  if (!host) {
    if (!cloudWakeUnknownLogged.has(deviceId)) {
      cloudWakeUnknownLogged.add(deviceId);
      log(
        `[CLOUD] work is waiting for ${label ?? deviceId.slice(0, 8)} but this machine's host registry has no entry for it — another machine (or \`swarm hosts wake\`) must boot it`,
      );
    }
    return;
  }
  cloudWakeInFlight.add(deviceId);
  try {
    log(
      `[CLOUD] waking ${host.id} (${label ?? deviceId.slice(0, 8)}) — work is queued for it`,
    );
    // Through the host reports, like the web's Wake button: "wake running",
    // then its outcome, reach the host's row, and the session waiting on this
    // host shows each as it happens.
    const res = await (
      await hostReports()
    ).run(deviceId, "wake", ["cloud", "wake", host.id], 6 * 60 * 1000);
    if (res.ok) log(`[CLOUD] ${host.id} is up: ${res.tail.split(" · ").pop()}`);
    else
      log(
        `[CLOUD] wake of ${host.id} failed (exit ${res.code}): ${res.tail}`,
        "warn",
      );
  } finally {
    cloudWakeInFlight.delete(deviceId);
  }
}

async function reachableTransferHosts(): Promise<RemoteHost[]> {
  return reachableRemoteHosts(listScalewayHosts());
}

export async function pushCredentialToRemoteHosts(
  reason: string,
  opts: { onlyIfChanged?: boolean } = {},
): Promise<void> {
  if (isRemoteDevice() || remoteCredPushInFlight) return;
  remoteCredPushInFlight = true;
  try {
    if (opts.onlyIfChanged) {
      const gate = await readPushableCredentialAsync();
      const hash = gate.cred
        ? createHash("sha256").update(gate.cred).digest("hex")
        : null;
      if (hash !== null && hash === lastPushedCredHash) return; // in step — the common case
    }
    const hosts = await reachableTransferHosts();
    if (!hosts.length) return;
    let res: Awaited<ReturnType<typeof copyCredentialToRemoteAsync>> | null =
      null;
    for (const host of hosts) {
      res = await copyCredentialToRemoteAsync(host);
      if (!res.pushed) break; // an unpushable credential is unpushable everywhere
      log(
        `[REMOTE-AUTH] pushed fresh credential to ${host.user}@${host.address} (${reason})`,
      );
    }
    if (!res) return;
    if (!res.pushed) {
      // Log a skip once per distinct reason, not every 60s tick: the state is
      // what matters ("local login is down"), not the polling.
      if (res.reason !== lastCredSkipReason) {
        log(`[REMOTE-AUTH] push skipped (${reason}): ${res.reason}`);
        lastCredSkipReason = res.reason ?? "unknown";
      }
      return;
    }
    lastCredSkipReason = null;
    const hash = createHash("sha256").update(res.cred!).digest("hex");
    const changed = hash !== lastPushedCredHash;
    lastPushedCredHash = hash;
    // A changed credential is the recovery event for remote sessions parked on
    // "Login expired" (CC re-reads the store on its next turn) — nudge them.
    const syncService = remoteHostLinksHost().syncService();
    if (changed && syncService) {
      syncService
        .reviveRemoteAuthBlocked()
        .then((n) => {
          if (n > 0)
            log(
              `[REMOTE-AUTH] queued continue for ${n} auth-blocked remote session(s)`,
            );
        })
        .catch((err) =>
          log(
            `[REMOTE-AUTH] remote auth revive failed: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
    }
  } catch (err) {
    log(
      `[REMOTE-AUTH] credential push failed (${reason}): ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    remoteCredPushInFlight = false;
  }
}

// Provider-key store fan-out (pl-207): the same one-way primary→remote push as the
// CC credential. The primary is canonical; a remote never originates keys. Deduped
// by content hash so an unchanged store is a no-op. An absent local store pushes
// `null`, which removes the remote file — clearing a key here clears it there.
let remoteKeysPushInFlight = false;
let lastPushedKeysHash: string | null = null;

function readLocalProviderKeysBlob(): string | null {
  try {
    return fs.readFileSync(providerKeyStorePath(CONFIG_DIR), "utf-8");
  } catch {
    return null;
  }
}

export async function pushProviderKeysToRemoteHosts(
  reason: string,
  opts: { onlyIfChanged?: boolean } = {},
): Promise<void> {
  if (isRemoteDevice() || remoteKeysPushInFlight) return;
  remoteKeysPushInFlight = true;
  try {
    const blob = readLocalProviderKeysBlob();
    const hash =
      blob === null ? "∅" : createHash("sha256").update(blob).digest("hex");
    if (opts.onlyIfChanged && hash === lastPushedKeysHash) return; // in step — the common case
    const hosts = await reachableTransferHosts();
    if (!hosts.length) return;
    for (const host of hosts) {
      await copyProviderKeysToRemoteAsync(host, blob);
    }
    const changed = hash !== lastPushedKeysHash;
    lastPushedKeysHash = hash;
    if (changed) {
      log(
        `[REMOTE-KEYS] pushed provider keys to ${hosts.map((h) => `${h.user}@${h.address}`).join(", ")} (${reason}${blob === null ? ", cleared" : ""})`,
      );
    }
  } catch (err) {
    log(
      `[REMOTE-KEYS] provider-key push failed (${reason}): ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    remoteKeysPushInFlight = false;
  }
}

// Agent logins fan-out (remote/agentAuth.ts): codex, grok, gemini, opencode
// and pi logins plus the settings.json provider keys, ONE bundle per host
// over ssh stdin to the python receiver, on the credential loop's cadence.
// The hash gate is PER HOST (user@address → the hash last attempted there),
// never global: a host that slept through a change comes back on a new
// address with no entry and converges on the next 60-s tick instead of the
// 30-min backfill. A host whose push failed is left alone until the bundle
// changes or the periodic tick (a push retried every minute keeps a broken
// box awake); an exit-3 refusal (another user's logins on the box) is logged
// once per host. Codex's own `last_refresh` field moves the hash on every
// rotation, so a laptop re-login lands within a minute.
let remoteAgentAuthPushInFlight = false;
const lastPushedAgentAuthHashByHost = new Map<string, string>();
const agentAuthRefusalLogged = new Set<string>();
const agentAuthKeptLogged = new Set<string>();
const lastAgentAuthSkipKeyByGroup = new Map<string, string | null>();

export async function pushAgentAuthToRemoteHosts(
  reason: string,
  opts: { onlyIfChanged?: boolean } = {},
): Promise<void> {
  if (isRemoteDevice() || remoteAgentAuthPushInFlight) return;
  remoteAgentAuthPushInFlight = true;
  try {
    const config = remoteHostLinksHost().readConfig();
    if (!config?.user_id) return;
    const home = laptopHome();
    const reachable = await reachableTransferHosts();
    if (reachable.length) await primeGhToken(home);
    // One bundle per host home and login setting: a tool login that names
    // laptop paths is rewritten to the home it lands in, and a host gets only
    // the logins its registry entry lets travel (`swarm hosts logins`).
    for (const {
      key: group,
      hostHome,
      logins,
      hosts: members,
    } of agentAuthPushGroups(reachable, remoteHome)) {
      const { bundle, skipped, envSkipped } = collectAgentAuthBundle({
        home,
        now: Date.now(),
        userId: config.user_id,
        deviceId: deviceId(),
        hostHome,
        logins,
      });
      assertNoLaptopPaths(bundle, home);
      // Skipped sources once per distinct set, not every tick: the state is
      // what matters ("codex is logged out here"), not the polling.
      const skipKey =
        [
          ...skipped.map((s) => `${s.id}:${s.reason}`),
          ...envSkipped.map((e) => `env ${e.key}:${e.reason}`),
        ]
          .sort()
          .join("|") || null;
      if (skipKey !== lastAgentAuthSkipKeyByGroup.get(group)) {
        lastAgentAuthSkipKeyByGroup.set(group, skipKey);
        if (skipped.length)
          log(
            `[REMOTE-AUTH] agent logins skipped: ${skipped.map((s) => `${s.id} ${s.reason}`).join(", ")}`,
          );
        if (envSkipped.length)
          log(
            `[REMOTE-AUTH] settings.json env keys not mirrored: ${envSkipped.map((e) => `${e.key} (${e.reason})`).join(", ")}`,
          );
      }
      const hash = bundleHash(bundle);
      const hosts = planAgentAuthPush(
        members,
        hash,
        lastPushedAgentAuthHashByHost,
        opts,
      );
      for (const host of hosts) {
        const key = agentAuthHostKey(host);
        const res = await copyAgentAuthToRemoteAsync(host, bundle);
        const changed = lastPushedAgentAuthHashByHost.get(key) !== hash;
        lastPushedAgentAuthHashByHost.set(key, hash);
        if (!res.pushed) {
          if (res.reason?.includes("another user")) {
            if (!agentAuthRefusalLogged.has(key)) {
              agentAuthRefusalLogged.add(key);
              log(
                `[REMOTE-AUTH] ${key} refused the agent logins: ${res.reason}`,
                "warn",
              );
            }
          } else
            log(
              `[REMOTE-AUTH] agent logins push to ${key} failed (${reason}): ${res.reason}`,
              "warn",
            );
          continue;
        }
        agentAuthRefusalLogged.delete(key);
        for (const k of res.kept) {
          const kk = `${key}:${k}`;
          if (!agentAuthKeptLogged.has(kk)) {
            agentAuthKeptLogged.add(kk);
            log(`[REMOTE-AUTH] ${key}: ${keptLoginNote(k)}`);
          }
        }
        if (!res.kept.length)
          for (const kk of [...agentAuthKeptLogged])
            if (kk.startsWith(`${key}:`)) agentAuthKeptLogged.delete(kk);
        for (const e of res.errors ?? [])
          log(`[REMOTE-AUTH] ${key}: ${e}`, "warn");
        if (changed)
          log(
            `[REMOTE-AUTH] pushed agent logins (${describeBundle(bundle)}) to ${key} (${reason})`,
          );
      }
    }
  } catch (err) {
    log(
      `[REMOTE-AUTH] agent logins push failed (${reason}): ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    remoteAgentAuthPushInFlight = false;
  }
}
