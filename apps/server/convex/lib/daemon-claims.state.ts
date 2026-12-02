import { MOVE_FILES_COMMAND_TTL_MS } from "@codecast/daemon/daemonCommands";
import type { Doc, Id } from "../_generated/dataModel";
import type {
  DatabaseReader,
  DatabaseWriter,
  MutationCtx,
} from "../_generated/server";
import { isCurrentCronSweep } from "./cron-sweep.rules";

export const TRIGGER_LEASE_MS = 5 * 60_000;
export const COMMAND_LEASE_MS = 120_000;

export const EXCLUSIVE_COMMANDS: ReadonlySet<string> = new Set([
  "run_workflow",
  "move_files",
]);

type DaemonClaimRow = Doc<"claims"> & { kind: "trigger" | "command" };

export type DaemonLease = {
  status: "held";
  token: number;
  grantedAt: number;
  leaseUntil: number;
};
export type DaemonRefusal = { status: "free" | "stale_token" | "wrong_holder" };

function nextDaemonToken(row: Doc<"claims"> | null, now: number) {
  return Math.max((row?.token ?? 0) + 1, now);
}

function daemonLease(row: Doc<"claims">): DaemonLease {
  return {
    status: "held",
    token: row.token,
    grantedAt: row.granted_at ?? 0,
    leaseUntil: row.lease_until,
  };
}

function checkDaemonHolder(
  row: Doc<"claims"> | null,
  daemon: string,
  token: number,
): DaemonLease | DaemonRefusal {
  if (!row || row.daemon === undefined) return { status: "free" };
  if (row.daemon !== daemon) return { status: "wrong_holder" };
  if (row.token !== token) return { status: "stale_token" };
  return daemonLease(row);
}

async function releaseDaemonRow(
  db: DatabaseWriter,
  row: Doc<"claims">,
  leaseUntil = 0,
) {
  await db.patch(row._id, { daemon: undefined, lease_until: leaseUntil });
}

export function findTriggerClaim(
  db: DatabaseReader,
  task: Id<"agent_tasks">,
): Promise<DaemonClaimRow | null> {
  return db
    .query("claims")
    .withIndex("by_agent_task", (q) => q.eq("agent_task_id", task))
    .unique() as Promise<DaemonClaimRow | null>;
}

export async function heldTriggerLease(
  db: DatabaseReader,
  task: Id<"agent_tasks">,
  daemon: string,
): Promise<DaemonLease | null> {
  const row = await findTriggerClaim(db, task);
  return row?.daemon === daemon ? daemonLease(row) : null;
}

export async function grantTriggerLease(
  db: DatabaseWriter,
  task: Id<"agent_tasks">,
  daemon: string,
  now: number,
): Promise<DaemonLease> {
  const row = await findTriggerClaim(db, task);
  const lease = {
    daemon,
    token: nextDaemonToken(row, now),
    granted_at: now,
    lease_until: now + TRIGGER_LEASE_MS,
  };
  if (row) await db.patch(row._id, lease);
  else
    await db.insert("claims", {
      kind: "trigger",
      agent_task_id: task,
      ...lease,
    });
  return {
    status: "held",
    token: lease.token,
    grantedAt: now,
    leaseUntil: lease.lease_until,
  };
}

export function isUnansweredTriggerClaim(
  lease: DaemonLease | null,
  now: number,
): boolean {
  return !!lease && now - lease.grantedAt < TRIGGER_LEASE_MS;
}

export async function renewTriggerLease(
  db: DatabaseWriter,
  task: Id<"agent_tasks">,
  daemon: string,
  token: number,
  now: number,
): Promise<DaemonLease | DaemonRefusal> {
  const row = await findTriggerClaim(db, task);
  const held = checkDaemonHolder(row, daemon, token);
  if (!row || held.status !== "held") return held;
  const leaseUntil = Math.max(row.lease_until, now + TRIGGER_LEASE_MS);
  await db.patch(row._id, { lease_until: leaseUntil });
  return { ...held, leaseUntil };
}

export async function releaseTriggerLease(
  db: DatabaseWriter,
  task: Id<"agent_tasks">,
  daemon: string,
  token: number,
): Promise<{ status: "cleared"; token: number } | DaemonRefusal> {
  const row = await findTriggerClaim(db, task);
  const held = checkDaemonHolder(row, daemon, token);
  if (held.status !== "held") return held;
  if (!row) return { status: "free" };
  await releaseDaemonRow(db, row);
  return { status: "cleared", token: row.token };
}

export async function endTriggerLease(
  db: DatabaseWriter,
  task: Id<"agent_tasks">,
) {
  const row = await findTriggerClaim(db, task);
  if (row?.daemon !== undefined) await releaseDaemonRow(db, row);
}

export async function deleteTriggerClaim(
  db: DatabaseWriter,
  task: Id<"agent_tasks">,
) {
  const row = await findTriggerClaim(db, task);
  if (row) await db.delete(row._id);
}

export function lapsedTriggerClaims(db: DatabaseReader, now: number) {
  return db
    .query("claims")
    .withIndex("by_kind_lease_until", (q) =>
      q.eq("kind", "trigger").gt("lease_until", 0).lt("lease_until", now),
    );
}

export type CommandClaimer = { bootId: string; deviceId?: string };
export type CommandClaimDecision =
  | "grant"
  | "already_executed"
  | "held_by_other";
type ClaimableCommand = Pick<
  Doc<"daemon_commands">,
  "_id" | "command" | "executed_at"
>;

const GLOBAL_SCOPE = "global";
const UNKNOWN_DEVICE_SCOPE = "device";

function commandScope(command: string, deviceId: string | undefined) {
  if (EXCLUSIVE_COMMANDS.has(command)) return GLOBAL_SCOPE;
  return !deviceId
    ? UNKNOWN_DEVICE_SCOPE
    : `${UNKNOWN_DEVICE_SCOPE}:${deviceId}`;
}

export function commandClaimDevice(row: Pick<Doc<"claims">, "scope">) {
  const prefix = `${UNKNOWN_DEVICE_SCOPE}:`;
  if (!row.scope?.startsWith(prefix)) return undefined;
  const device = row.scope.slice(prefix.length);
  return device || undefined;
}

function commandLeaseMs(command: string) {
  return command === "move_files"
    ? MOVE_FILES_COMMAND_TTL_MS
    : COMMAND_LEASE_MS;
}

function scopesContend(held: string | undefined, wanted: string) {
  return (
    held === GLOBAL_SCOPE ||
    wanted === GLOBAL_SCOPE ||
    held === UNKNOWN_DEVICE_SCOPE ||
    wanted === UNKNOWN_DEVICE_SCOPE ||
    held === wanted
  );
}

export function commandClaims(
  db: DatabaseReader,
  command: Id<"daemon_commands">,
): Promise<DaemonClaimRow[]> {
  return db
    .query("claims")
    .withIndex("by_command_scope", (q) => q.eq("command_id", command))
    .collect() as Promise<DaemonClaimRow[]>;
}

export function decideCommandClaim(
  command: ClaimableCommand,
  claims: ReadonlyArray<Doc<"claims">>,
  claimer: CommandClaimer,
  now: number,
): CommandClaimDecision {
  if (command.executed_at !== undefined) return "already_executed";
  const wanted = commandScope(command.command, claimer.deviceId);
  const rival = claims.some(
    (row) =>
      row.daemon !== undefined &&
      row.daemon !== claimer.bootId &&
      row.lease_until > now &&
      scopesContend(row.scope, wanted),
  );
  return rival ? "held_by_other" : "grant";
}

export async function claimCommand(
  db: DatabaseWriter,
  command: ClaimableCommand,
  claimer: CommandClaimer,
  now: number,
): Promise<DaemonLease | { status: Exclude<CommandClaimDecision, "grant"> }> {
  const claims = await commandClaims(db, command._id);
  const decision = decideCommandClaim(command, claims, claimer, now);
  if (decision !== "grant") return { status: decision };
  const scope = commandScope(command.command, claimer.deviceId);
  const row = claims.find((claim) => claim.scope === scope) ?? null;
  const renewed =
    row?.daemon === claimer.bootId && row.lease_until > now ? row : null;
  const lease = {
    daemon: claimer.bootId,
    token: renewed ? renewed.token : nextDaemonToken(row, now),
    granted_at: renewed?.granted_at ?? now,
    lease_until: now + commandLeaseMs(command.command),
  };
  if (row) await db.patch(row._id, lease);
  else
    await db.insert("claims", {
      kind: "command",
      command_id: command._id,
      scope,
      ...lease,
    });
  return {
    status: "held",
    token: lease.token,
    grantedAt: lease.granted_at,
    leaseUntil: lease.lease_until,
  };
}

export function commandVisibleToClaimer(
  command: ClaimableCommand,
  claims: ReadonlyArray<Doc<"claims">>,
  claimer: CommandClaimer,
  now: number,
): boolean {
  return decideCommandClaim(command, claims, claimer, now) !== "held_by_other";
}

export async function heldCommandLease(
  db: DatabaseReader,
  command: ClaimableCommand,
  bootId: string | undefined,
): Promise<DaemonLease | null> {
  if (bootId === undefined || command.executed_at !== undefined) return null;
  const row = (await commandClaims(db, command._id)).find(
    (claim) => claim.daemon === bootId,
  );
  return row ? daemonLease(row) : null;
}

export async function releaseCommandLease(
  db: DatabaseWriter,
  command: ClaimableCommand,
  bootId: string,
  token: number,
  now: number,
): Promise<{ status: "cleared"; token: number } | DaemonRefusal> {
  if (command.executed_at !== undefined) return { status: "free" };
  const claims = await commandClaims(db, command._id);
  const row = claims.find((claim) => claim.daemon === bootId) ?? null;
  const held = checkDaemonHolder(row, bootId, token);
  if (held.status !== "held") return held;
  if (!row) return { status: "free" };
  await releaseDaemonRow(db, row, Math.min(row.lease_until, now));
  return { status: "cleared", token: row.token };
}

export async function commandClaimOf(
  db: DatabaseReader,
  command: Id<"daemon_commands">,
): Promise<{ claimedAt: number; device?: string } | null> {
  const active = (await commandClaims(db, command)).filter(
    (row) => row.daemon !== undefined && row.granted_at !== undefined,
  );
  if (active.length === 0) return null;
  let latestGrant = active[0]!.granted_at!;
  for (const row of active) {
    if (row.granted_at! > latestGrant) latestGrant = row.granted_at!;
  }
  const current = active.filter((row) => row.lease_until > latestGrant);
  const pool = current.length > 0 ? current : active;
  let first = pool[0]!;
  for (const row of pool) {
    if (row.granted_at! < first.granted_at!) first = row;
  }
  return {
    claimedAt: first.granted_at!,
    device: commandClaimDevice(first),
  };
}

export async function deleteCommandClaims(
  db: DatabaseWriter,
  command: Id<"daemon_commands">,
) {
  for (const row of await commandClaims(db, command)) await db.delete(row._id);
}

export const COMMAND_CLAIM_RETENTION_MS = 24 * 3_600_000;

export async function filterVisiblePendingCommands<T extends ClaimableCommand>(
  db: DatabaseReader,
  commands: ReadonlyArray<T>,
  claimer: { bootId?: string; deviceId?: string },
  now: number,
): Promise<T[]> {
  if (claimer.bootId === undefined) return [...commands];
  const active = { bootId: claimer.bootId, deviceId: claimer.deviceId };
  const allClaims = await Promise.all(
    commands.map((command) => commandClaims(db, command._id)),
  );
  return commands.filter((command, index) =>
    commandVisibleToClaimer(command, allClaims[index]!, active, now),
  );
}

export async function pruneDaemonClaims(
  db: DatabaseWriter,
  now: number,
  limit: number,
): Promise<number> {
  const lapsed = await db
    .query("claims")
    .withIndex("by_kind_lease_until", (q) =>
      q
        .eq("kind", "command")
        .lt("lease_until", now - COMMAND_CLAIM_RETENTION_MS),
    )
    .take(limit);
  for (const row of lapsed) await db.delete(row._id);
  return lapsed.length;
}

export const PRUNE_DAEMON_LEASES_BATCH = 64;

export async function pruneDaemonLeaseBatch(
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  next: Parameters<MutationCtx["scheduler"]["runAfter"]>[1],
  token: number | undefined,
  now: number,
): Promise<number> {
  if (
    token !== undefined &&
    !(await isCurrentCronSweep(ctx.db, "reclaim", token))
  )
    return 0;
  const deleted = await pruneDaemonClaims(
    ctx.db,
    now,
    PRUNE_DAEMON_LEASES_BATCH,
  );
  if (deleted === PRUNE_DAEMON_LEASES_BATCH) {
    await ctx.scheduler.runAfter(0, next, token !== undefined ? { token } : {});
  }
  return deleted;
}
