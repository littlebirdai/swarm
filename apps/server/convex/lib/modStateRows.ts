import type { Doc, Id } from "../_generated/dataModel";
import { heldKeysFor } from "./accessKeys";
import { localGrantOf, localGrantRefusal } from "./localModGrant";

type Ctx = { db: any };
type ModRef = Pick<
  Doc<"mods">,
  "_id" | "user_id" | "name" | "team_id" | "shared"
>;

export const MOD_STATE_COLLECTION = "mod-state";
export const MOD_STATE_MAX_VALUE = 200_000;
export const MOD_STATE_MAX_KEYS = 100;
const TITLE_MAX = 500;

export type ModStateRow = {
  _id: Id<"ext_rows">;
  _creationTime: number;
  mod_id: Id<"mods">;
  user_id: Id<"users">;
  key: string;
  value: unknown;
  device_name?: string;
  updated_at: number;
};

export function modStateWorkspace(mod: ModRef): string {
  return mod.shared && mod.team_id
    ? `team:${mod.team_id}`
    : `user:${mod.user_id}`;
}

function workspacesOf(mod: ModRef): string[] {
  const personal = `user:${mod.user_id}`;
  return mod.team_id ? [personal, `team:${mod.team_id}`] : [personal];
}

function stateRowsIn(ctx: Ctx, workspace: string, mod: ModRef) {
  return ctx.db
    .query("ext_rows")
    .withIndex("by_workspace_ext_k1", (q: any) =>
      q
        .eq("workspace", workspace)
        .eq("extension_id", mod.name)
        .eq("collection", MOD_STATE_COLLECTION)
        .eq("k1", String(mod._id)),
    );
}

export function toModStateRow(row: Doc<"ext_rows">): ModStateRow {
  return {
    _id: row._id,
    _creationTime: row._creationTime,
    mod_id: row.fields.mod_id,
    user_id: row.user_id,
    key: row.fields.key,
    value: row.fields.value,
    ...(row.fields.device_name !== undefined
      ? { device_name: row.fields.device_name }
      : {}),
    updated_at: row.updated_at,
  };
}

export async function readModState(
  ctx: Ctx,
  mod: ModRef,
  held: ReadonlySet<string>,
): Promise<ModStateRow[]> {
  const workspace = modStateWorkspace(mod);
  if (!held.has(workspace)) return [];
  if (localGrantRefusal(await localGrantOf(ctx, mod))) return [];
  const rows = await stateRowsIn(ctx, workspace, mod).take(
    MOD_STATE_MAX_KEYS + 1,
  );
  return rows.map(toModStateRow);
}

export async function writeModState(
  ctx: Ctx,
  mod: ModRef,
  userId: Id<"users">,
  key: string,
  value: unknown,
  deviceName?: string,
): Promise<{ ok: true; unchanged?: true } | { error: string }> {
  const text = JSON.stringify(value ?? null);
  if (text.length > MOD_STATE_MAX_VALUE)
    return {
      error: `a published value holds at most ${MOD_STATE_MAX_VALUE / 1000} KB`,
    };
  const workspace = modStateWorkspace(mod);
  if (!(await heldKeysFor(ctx, userId)).has(workspace))
    return { error: `you no longer hold the workspace of ${mod.name}` };
  const rows: Doc<"ext_rows">[] = await stateRowsIn(ctx, workspace, mod).take(
    MOD_STATE_MAX_KEYS + 1,
  );
  const existing = rows.find((row) => row.fields?.key === key);
  if (
    existing &&
    JSON.stringify(existing.fields.value ?? null) === text &&
    existing.fields.device_name === deviceName
  )
    return { ok: true, unchanged: true };
  const now = Date.now();
  const fields = {
    mod_id: mod._id,
    key,
    value: value ?? null,
    ...(deviceName !== undefined ? { device_name: deviceName } : {}),
  };
  if (existing) {
    await ctx.db.patch(existing._id, { fields, updated_at: now });
    return { ok: true };
  }
  if (rows.length >= MOD_STATE_MAX_KEYS)
    return { error: `a mod publishes at most ${MOD_STATE_MAX_KEYS} keys` };
  const teamId = workspace.startsWith("team:") ? mod.team_id : undefined;
  await ctx.db.insert("ext_rows", {
    extension_id: mod.name,
    collection: MOD_STATE_COLLECTION,
    workspace,
    ...(teamId ? { team_id: teamId } : {}),
    user_id: userId,
    prefix: MOD_STATE_COLLECTION,
    number: 0,
    short_id: MOD_STATE_COLLECTION,
    title: key.slice(0, TITLE_MAX),
    k1: String(mod._id),
    fields,
    created_at: now,
    updated_at: now,
  });
  return { ok: true };
}

export async function deleteModState(
  ctx: Ctx,
  mod: ModRef,
  budget: number,
): Promise<number> {
  let deleted = 0;
  for (const workspace of workspacesOf(mod)) {
    if (deleted >= budget) break;
    const rows = await stateRowsIn(ctx, workspace, mod).take(budget - deleted);
    for (const row of rows) await ctx.db.delete(row._id);
    deleted += rows.length;
  }
  return deleted;
}
