import { workflowRunJoin } from "./workflow-run.derivation";

export type JoinSourceTable =
  | "plans"
  | "tasks"
  | "conversations"
  | "workflow_runs"
  | "org_roles"
  | "users";

const UNTRACKED_SOURCES = ["workflow_runs", "org_roles", "users"] as const;
const DEPENDENT_CAP = 100;
const AUTHOR_DEPENDENT_CAP = 200;

export function untrackedJoinSource(
  db: { normalizeId?: (table: string, id: any) => any },
  id: any,
): JoinSourceTable | null {
  if (typeof db.normalizeId !== "function") return null;
  for (const table of UNTRACKED_SOURCES)
    if (db.normalizeId(table, id)) return table;
  return null;
}

function handoffJoin(conv: any) {
  return conv
    ? {
        short_id: conv.short_id ?? null,
        title: conv.title ?? null,
        agent_type: conv.agent_type ?? null,
        model: conv.model ?? null,
      }
    : null;
}

function isHandoffChild(conv: any): boolean {
  return (
    !!conv?.parent_conversation_id &&
    conv.parent_message_uuid === "plan-handoff" &&
    !conv.is_subagent
  );
}

export function joinProjection(table: JoinSourceTable, doc: any): unknown {
  if (!doc) return null;
  switch (table) {
    case "plans":
    case "tasks":
      return {
        short_id: doc.short_id ?? null,
        title: doc.title ?? null,
        status: doc.status ?? null,
      };
    case "workflow_runs":
      return workflowRunJoin(doc);
    case "users":
      return { name: doc.name ?? null, email: doc.email ?? null };
    case "org_roles": {
      const { _creationTime, updated_at, ...rest } = doc;
      return rest;
    }
    case "conversations":
      return {
        handoff: handoffJoin(doc),
        handoffChild: isHandoffChild(doc),
        parent: doc.parent_conversation_id ?? null,
      };
  }
}

function sameJoin(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

async function idsBy(
  db: any,
  index: string,
  field: string,
  value: any,
  cap = DEPENDENT_CAP,
): Promise<string[]> {
  const rows = await db
    .query("conversations")
    .withIndex(index, (q: any) => q.eq(field, value))
    .order("desc")
    .take(cap);
  return rows.map((row: any) => String(row._id));
}

export async function joinDependents(
  db: any,
  table: JoinSourceTable,
  id: any,
  before: any,
  after: any,
): Promise<string[]> {
  if (
    table !== "conversations" &&
    sameJoin(joinProjection(table, before), joinProjection(table, after))
  )
    return [];
  switch (table) {
    case "plans":
      return idsBy(db, "by_active_plan", "active_plan_id", id);
    case "tasks":
      return idsBy(db, "by_active_task", "active_task_id", id);
    case "workflow_runs":
      return idsBy(db, "by_workflow_run", "workflow_run_id", id);
    case "org_roles":
      return [
        ...(await idsBy(db, "by_org_role", "org_role_id", id)),
        ...(await idsBy(db, "by_standing_role", "standing_role_id", id)),
      ];
    case "users": {
      const authored = await db
        .query("conversations")
        .withIndex("by_user_updated", (q: any) => q.eq("user_id", id))
        .order("desc")
        .take(AUTHOR_DEPENDENT_CAP);
      return [
        ...(await idsBy(db, "by_owner_user", "owner_user_id", id)),
        ...authored.map((row: any) => String(row._id)),
      ];
    }
    case "conversations": {
      const out: string[] = [];
      for (const doc of [before, after]) {
        if (!doc) continue;
        if (doc.handed_off_from_conversation_id)
          out.push(String(doc.handed_off_from_conversation_id));
        if (doc.handed_off_to_conversation_id)
          out.push(String(doc.handed_off_to_conversation_id));
        if (isHandoffChild(doc)) out.push(String(doc.parent_conversation_id));
      }
      return out;
    }
  }
}

const JOIN_FIELDS: Record<JoinSourceTable, ReadonlySet<string> | null> = {
  plans: new Set(["short_id", "title", "status"]),
  tasks: new Set(["short_id", "title", "status"]),
  workflow_runs: new Set([
    "status",
    "run_kind",
    "workflow_name",
    "node_statuses",
    "agent_count",
    "created_at",
  ]),
  users: new Set(["name", "email"]),
  org_roles: null,
  conversations: new Set([
    "short_id",
    "title",
    "agent_type",
    "model",
    "parent_conversation_id",
    "parent_message_uuid",
    "is_subagent",
    "handed_off_from_conversation_id",
    "handed_off_to_conversation_id",
  ]),
};

export function joinSourceTable(table: string | null): JoinSourceTable | null {
  return table && table in JOIN_FIELDS ? (table as JoinSourceTable) : null;
}

export function touchesJoin(
  table: JoinSourceTable,
  fields: Record<string, unknown>,
): boolean {
  const watched = JOIN_FIELDS[table];
  return Object.keys(fields).some((key) => !watched || watched.has(key));
}

export function onlyJoinStamp(fields: Record<string, unknown>): boolean {
  const keys = Object.keys(fields);
  return keys.length === 1 && keys[0] === "joins_changed_at";
}

export async function refreshJoinDependents(
  db: any,
  touch: (id: any, fields: { joins_changed_at: number }) => Promise<unknown>,
  table: JoinSourceTable,
  id: any,
  before: any,
  after: any,
  touched: Set<string>,
): Promise<void> {
  const self = String(id);
  const dependents = new Set(
    await joinDependents(db, table, id, before, after),
  );
  dependents.delete(self);
  if (dependents.size === 0) return;
  const at = Date.now();
  for (const dependent of dependents) {
    if (touched.has(dependent)) continue;
    touched.add(dependent);
    const conversationId = db.normalizeId("conversations", dependent);
    if (!conversationId || !(await db.get(conversationId))) continue;
    await touch(conversationId, { joins_changed_at: at });
  }
}
