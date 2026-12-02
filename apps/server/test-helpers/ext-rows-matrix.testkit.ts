import type { Id } from "../convex/_generated/dataModel";

type Placement = {
  user_id: Id<"users">;
  team_id?: Id<"teams">;
  workspace: string;
};

const BUG_COLLECTION = {
  name: "bug",
  prefix: "bug",
  home: "workspace",
  fields: {},
};

export async function seedMatrixExtRows(
  db: { insert: (table: any, row: any) => Promise<string> },
  placements: Record<string, Placement>,
  grantedBy: Id<"users">,
  now: number,
): Promise<Record<string, string>> {
  for (const workspace of new Set(
    Object.values(placements).map((p) => p.workspace),
  ))
    await db.insert("ext_grants", {
      extension_id: "bugs",
      version_range: ">=0",
      workspace,
      user_id: grantedBy,
      state: "granted",
      capabilities: ["read:ext.bug", "write:ext.bug"],
      requested_capabilities: [],
      collections: [BUG_COLLECTION],
      created_at: now,
      updated_at: now,
    });
  const rows: Record<string, string> = {};
  let number = 0;
  for (const [place, p] of Object.entries(placements))
    rows[place] = await db.insert("ext_rows", {
      ...p,
      title: `${place} row`,
      extension_id: "bugs",
      collection: "bug",
      prefix: "bug",
      number: ++number,
      short_id: `bug-${number}`,
      fields: {},
      created_at: now,
      updated_at: now,
    });
  return rows;
}
