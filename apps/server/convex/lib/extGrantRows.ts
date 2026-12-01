import { initialExtGrant, type ExtGrantState } from "@codecast/mods/ext-grants";
import type { Doc } from "../_generated/dataModel";

type Ctx = { db: any };

export function grantStateOf(
  row: Doc<"ext_grants"> | null,
  extensionId: string,
  workspace: string,
): ExtGrantState {
  if (!row) return initialExtGrant(extensionId, workspace);
  return {
    phase: row.state,
    extensionId: row.extension_id,
    versionRange: row.version_range,
    workspace: row.workspace,
    capabilities: [...row.capabilities],
    requestedCapabilities: [...row.requested_capabilities],
    grantedBy: row.granted_by ? String(row.granted_by) : null,
    requestedBy: row.requested_by ? String(row.requested_by) : null,
    ...(row.machine_id ? { machineId: row.machine_id } : {}),
    ...(row.granted_by_machine_owner !== undefined
      ? { grantedByMachineOwner: row.granted_by_machine_owner }
      : {}),
    updatedAt: row.updated_at,
  };
}

export async function grantRowFor(
  ctx: Ctx,
  workspace: string,
  extensionId: string,
): Promise<Doc<"ext_grants"> | null> {
  return await ctx.db
    .query("ext_grants")
    .withIndex("by_workspace_extension", (q: any) =>
      q.eq("workspace", workspace).eq("extension_id", extensionId),
    )
    .unique();
}
