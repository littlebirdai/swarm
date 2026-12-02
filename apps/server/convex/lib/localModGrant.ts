import type { Id } from "../_generated/dataModel";
import { grantRowFor } from "./extGrantRows";

type Ctx = { db: any };

export type LocalModGrant = {
  state: string;
  capabilities: string[];
  machine_id?: string;
  granted_by_machine_owner?: boolean;
};

export function localGrantWorkspace(mod: { user_id: Id<"users"> }): string {
  return `user:${mod.user_id}`;
}

export async function localGrantOf(
  ctx: Ctx,
  mod: { user_id: Id<"users">; name: string },
): Promise<LocalModGrant | null> {
  const row = await grantRowFor(ctx, localGrantWorkspace(mod), mod.name);
  if (!row) return null;
  return {
    state: row.state,
    capabilities: [...row.capabilities],
    ...(row.machine_id ? { machine_id: row.machine_id } : {}),
    ...(row.granted_by_machine_owner !== undefined
      ? { granted_by_machine_owner: row.granted_by_machine_owner }
      : {}),
  };
}

export function localGrantRefusal(grant: LocalModGrant | null): string | null {
  if (grant?.state === "granted") return null;
  return `the extension grant is ${grant?.state ?? "missing"}`;
}

const OPEN_CALLS_SCANNED = 120;

export async function failOpenLocalCalls(
  ctx: Ctx,
  workspace: string,
  extensionId: string,
  reason: string,
): Promise<number> {
  if (!workspace.startsWith("user:")) return 0;
  const userId = ctx.db.normalizeId("users", workspace.slice(5));
  if (!userId) return 0;
  const mod = await ctx.db
    .query("mods")
    .withIndex("by_user_name", (q: any) =>
      q.eq("user_id", userId).eq("name", extensionId),
    )
    .first();
  if (!mod) return 0;
  const calls = await ctx.db
    .query("mod_calls")
    .withIndex("by_mod_created", (q: any) => q.eq("mod_id", mod._id))
    .order("desc")
    .take(OPEN_CALLS_SCANNED);
  const now = Date.now();
  let failed = 0;
  for (const call of calls) {
    if (call.status !== "pending" && call.status !== "running") continue;
    await ctx.db.patch(call._id, {
      status: "failed",
      error: reason,
      updated_at: now,
    });
    failed++;
  }
  return failed;
}
