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
