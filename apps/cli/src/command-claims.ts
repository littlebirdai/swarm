import * as fs from "fs";
import * as path from "path";
import { randomBytes } from "node:crypto";
import { type Config, resolveSiteUrl } from "./config/types.js";
import { defaultConfigDir } from "./config/configDir.js";
import { deviceId } from "./remote/device.js";
import { log } from "./daemon-log.js";
import { unreleasedClaims } from "./daemon-commands/cloud.js";
import type { ClaimAnswer } from "./daemon-commands/dependencies.js";

// Which daemon process this is. Two daemons can briefly share a device (an
// upgrade, a rogue self spawn); the boot id is what lets the server hand each
// command to exactly one of them.
export const BOOT_ID = randomBytes(8).toString("hex");
// Command leases this process holds, kept on disk so the NEXT daemon can give
// them back. A restart is the common case on a busy machine, and most restart
// paths never reach the graceful shutdown: launchd kickstart kills us, the self
// heal exits straight away, the watchdog sends SIGKILL. Whatever this daemon
// claimed and did not finish would then stay hidden from its own replacement
// for the whole grace window, which is exactly the resume or kill a user is
// waiting on.
//
// One file per boot id, because only the boot id that took a lease may give it
// back. Two daemons briefly sharing a device would otherwise overwrite and
// delete each other's record, and the survivor's leases would strand.
const heldClaimsFile = (bootId: string, dir = defaultConfigDir()) =>
  path.join(dir, `daemon.claims.${bootId}.json`);
const HELD_CLAIMS_FILE_RE = /^daemon\.claims\.([0-9a-f]+)\.json$/;

// Commands this process holds a lease on and has not finished. A crashed
// claimer is what the lease grace window is for, but a `swarm restart` is the
// common case on a busy machine and it is not a crash: without a release the
// command stays hidden from this device's next daemon for the full two
// minutes, so a resume or a kill lands that late.
const heldClaimIds = new Map<string, number | undefined>();

export function heldClaimCount(): number {
  return heldClaimIds.size;
}

export function heldClaimToken(commandId: string): number | undefined {
  return heldClaimIds.get(commandId);
}

function heldTokens(): Record<string, number> {
  const tokens: Record<string, number> = {};
  for (const [id, token] of heldClaimIds)
    if (token !== undefined) tokens[id] = token;
  return tokens;
}

/** Mirror the held set to disk under this process's boot id. Only the boot id
 *  that took a lease can give it back, so the next daemon needs the id as much
 *  as it needs the list. Writes are tiny and only happen when a command is
 *  claimed or reported. */
function persistHeldClaims(): void {
  try {
    if (heldClaimIds.size === 0) {
      fs.unlinkSync(heldClaimsFile(BOOT_ID));
      return;
    }
    fs.writeFileSync(
      heldClaimsFile(BOOT_ID),
      JSON.stringify({
        boot_id: BOOT_ID,
        device_id: deviceId(),
        ids: [...heldClaimIds.keys()],
        tokens: heldTokens(),
      }),
      { mode: 0o600 },
    );
  } catch {}
}

export function holdClaim(commandId: string, token?: number): void {
  heldClaimIds.set(commandId, token);
  persistHeldClaims();
}

export function dropClaim(commandId: string): void {
  if (heldClaimIds.delete(commandId)) persistHeldClaims();
}

/** Ask the server for the lease on one command, or give it back. Answers null
 *  when the endpoint is unreachable, wedged or older than the claim. The caller
 *  reads that as "carry on". A claim that cannot be reached must never wedge
 *  every command on the machine. */
export async function requestCommandClaim(
  siteUrl: string,
  apiToken: string,
  commandId: string,
  opts: {
    release?: boolean;
    timeoutMs?: number;
    bootId?: string;
    token?: number;
  } = {},
): Promise<ClaimAnswer> {
  const sentAt = Date.now();
  try {
    const response = await fetch(`${siteUrl}/cli/command-claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 5000),
      body: JSON.stringify({
        api_token: apiToken,
        command_id: commandId,
        // Usually this process. A release left behind by the previous daemon
        // carries ITS boot id, because the server only lets the holder let go.
        boot_id: opts.bootId ?? BOOT_ID,
        // The lease is scoped to this machine. An untargeted command
        // (kill_session, an admin restart) is inserted for the whole fleet, so
        // a hold by another device must not hide it from this one.
        device_id: deviceId(),
        ...(opts.release ? { release: true } : {}),
        ...(opts.release && opts.token !== undefined
          ? { token: opts.token }
          : {}),
      }),
    });
    if (!response.ok) return null;
    return { ...(await response.json()), sentAt };
  } catch {
    return null;
  }
}

export async function releaseHeldClaims(
  config: Config,
  budgetMs: number,
): Promise<number> {
  if (heldClaimIds.size === 0) return 0;
  if (!config.auth_token || !config.convex_url) return 0;
  const siteUrl = resolveSiteUrl(config);
  const held = [...heldClaimIds];
  heldClaimIds.clear();
  const results = await Promise.all(
    held.map(([id, token]) =>
      requestCommandClaim(siteUrl, config.auth_token!, id, {
        release: true,
        timeoutMs: budgetMs,
        token,
      }),
    ),
  );
  const tokens = new Map(held);
  for (const id of unreleasedClaims(
    held.map(([id]) => id),
    results,
  ))
    holdClaim(id, tokens.get(id));
  persistHeldClaims();
  return results.filter((r) => r?.released).length;
}

function readHeldRecord(file: string): Array<{ id: string; token?: number }> {
  try {
    const record = JSON.parse(fs.readFileSync(file, "utf-8"));
    const tokens =
      record?.tokens && typeof record.tokens === "object" ? record.tokens : {};
    return Array.isArray(record?.ids)
      ? record.ids
          .filter((id: unknown): id is string => typeof id === "string")
          .map((id: string) =>
            typeof tokens[id] === "number" ? { id, token: tokens[id] } : { id },
          )
      : [];
  } catch {
    return [];
  }
}

/** Give back the leases the PREVIOUS daemon on this machine left behind, once,
 *  at boot. It covers every exit that skips the graceful shutdown: a launchd
 *  kickstart, a self heal, a watchdog SIGKILL, a crash. Without it the
 *  replacement cannot see those commands at all, because a hold is hidden from
 *  the other daemons on its own device. */
export async function releaseStrandedCommandClaims(
  config: Config,
  dir = defaultConfigDir(),
  currentBootId = BOOT_ID,
): Promise<number> {
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  const work: Array<{
    bootId: string;
    claims: Array<{ id: string; token?: number }>;
  }> = [];
  for (const name of entries) {
    // The boot id comes from the file NAME, which is what the writer could not
    // get wrong. The copy inside the body is there for a human reading it.
    const bootId = name.match(HELD_CLAIMS_FILE_RE)?.[1];
    if (!bootId || bootId === currentBootId) continue;
    const file = heldClaimsFile(bootId, dir);
    const claims = readHeldRecord(file);
    // Read once. A second boot must not re-release commands the fleet has
    // moved on from, and an unreadable record is never going to become
    // readable.
    try {
      fs.unlinkSync(file);
    } catch {}
    if (claims.length > 0) work.push({ bootId, claims });
  }
  if (work.length === 0) return 0;
  if (!config.auth_token || !config.convex_url) return 0;
  const siteUrl = resolveSiteUrl(config);
  const results = await Promise.all(
    work.flatMap(({ bootId, claims }) =>
      claims.map(({ id, token }) =>
        requestCommandClaim(siteUrl, config.auth_token!, id, {
          release: true,
          bootId,
          timeoutMs: 5_000,
          token,
        }),
      ),
    ),
  );
  const released = results.filter((r) => r?.released).length;
  if (released > 0)
    log(`Released ${released} command claim(s) stranded by a previous daemon`);
  return released;
}

const primedClaims = new Map<string, Promise<ClaimAnswer>>();

export function primeCommandClaims(
  ids: string[],
  siteUrl: string,
  apiToken: string,
): void {
  for (const id of ids) {
    if (primedClaims.has(id)) continue;
    primedClaims.set(
      id,
      requestCommandClaim(siteUrl, apiToken, id).catch(() => null),
    );
  }
}

/** The primed answer for one command, or a fresh claim when nothing primed it
 *  (a caller outside the batch paths). */
export function takePrimedClaim(
  commandId: string,
  siteUrl: string,
  apiToken: string,
): Promise<ClaimAnswer> {
  const primed = primedClaims.get(commandId);
  primedClaims.delete(commandId);
  return primed ?? requestCommandClaim(siteUrl, apiToken, commandId);
}

/** Hand back a lease this daemon primed but will not execute. The owner guard
 *  defers a session command to the device that owns the session, and that
 *  device is a different machine, but a peer daemon HERE would still be blocked
 *  by our hold. */
export function discardPrimedClaim(
  commandId: string,
  siteUrl: string,
  apiToken: string,
): void {
  const primed = primedClaims.get(commandId);
  if (!primed) return;
  primedClaims.delete(commandId);
  void primed
    .then((claim) => {
      if (claim?.claimed)
        return requestCommandClaim(siteUrl, apiToken, commandId, {
          release: true,
          token: claim.token,
        });
    })
    .catch(() => {});
}
