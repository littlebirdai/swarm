import type { RoleIcon } from "@codecast/org/roleIcon";
import type { SessionRoleSnapshot } from "./inbox-store";

export type IdentityRow = {
  _id: string;
  title?: string | null;
  character_avatar?: string | null;
  character_name?: string | null;
  standing_role_id?: string | null;
  org_role_id?: string | null;
  /** The bot identity a role's standing session acts as. A row that carries
   *  no role pointer of its own (a thin row, a conversation stub) is still
   *  found to be a role's through it. */
  acting_user_id?: string | null;
  role?: SessionRoleSnapshot | null;
};

/** The identity fields alone, lifted off a bigger row. Surfaces that carry a
 *  session into another shape — a mention item, a dropdown's live snapshot —
 *  pass this instead of the whole row, so they neither copy a session's churn
 *  nor read the character fields themselves. */
export function identityRowOf(
  row: IdentityRow & Record<string, unknown>,
): IdentityRow {
  return {
    _id: row._id,
    title: row.title ?? null,
    character_avatar: row.character_avatar ?? null,
    character_name: row.character_name ?? null,
    standing_role_id: row.standing_role_id ?? null,
    org_role_id: row.org_role_id ?? null,
    acting_user_id: row.acting_user_id ?? null,
    role: row.role ?? null,
  };
}

/** A wake signature of the identity fields alone. A surface that draws a face
 *  subscribes to this rather than to the row, whose ref flips on every
 *  heartbeat; built on identityRowOf so the two can never disagree on which
 *  fields make an identity. */
export function identitySig(
  row: (IdentityRow & Record<string, unknown>) | null | undefined,
): string {
  if (!row) return "";
  const r = identityRowOf(row);
  const role = r.role
    ? `${r.role._id}:${r.role.avatar}:${r.role.name}:${r.role.handle}:${r.role.given_name ?? ""}:${roleIconSig(r.role.icon)}`
    : "";
  return [
    r._id,
    r.character_avatar ?? "",
    r.character_name ?? "",
    r.standing_role_id ?? "",
    r.org_role_id ?? "",
    r.acting_user_id ?? "",
    role,
  ].join("|");
}

/** A short wake signature of a role's icon: its concept, accent and shapes
 *  digested, so a redraw repaints and a heartbeat never does. */
export function roleIconSig(icon: RoleIcon | null | undefined): string {
  if (!icon) return "";
  const text = JSON.stringify(icon.shapes);
  let h = 5381;
  for (let i = 0; i < text.length; i++)
    h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return `${icon.concept}/${icon.accent}/${h.toString(36)}`;
}
