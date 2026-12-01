import type { QueryCtx } from "../convex/_generated/server";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { allModules } from "../convex/testModules.testkit";
import type { PurgeNode } from "../convex/lib/purgeTree";

export const tables = (schema as any).tables as Record<string, any>;

export async function valueFor(
  ctx: any,
  val: any,
  made: Map<string, any>,
  depth: number,
): Promise<unknown> {
  switch (val.kind) {
    case "string":
      return "x";
    case "float64":
    case "number":
      return 1;
    case "int64":
    case "bigint":
      return 1n;
    case "boolean":
      return false;
    case "null":
      return null;
    case "any":
      return {};
    case "bytes":
      return new ArrayBuffer(1);
    case "literal":
      return val.value;
    case "union":
      return valueFor(ctx, val.members[0], made, depth);
    case "array":
      return [];
    case "record":
      return {};
    case "object": {
      const out: Record<string, unknown> = {};
      for (const [k, f] of Object.entries<any>(val.fields))
        if (f.isOptional !== "optional")
          out[k] = await valueFor(ctx, f, made, depth);
      return out;
    }
    case "id": {
      if (val.tableName === "_storage")
        return ctx.storage.store(new Blob(["x"]));
      if (!made.has(val.tableName)) {
        if (depth > 4)
          throw new Error(`reference chain too deep at ${val.tableName}`);
        made.set(
          val.tableName,
          await row(ctx, val.tableName, {}, made, depth + 1),
        );
      }
      return made.get(val.tableName);
    }
    default:
      throw new Error(`no fixture for validator kind ${val.kind}`);
  }
}

export async function row(
  ctx: any,
  table: string,
  fields: Record<string, unknown>,
  made: Map<string, any>,
  depth = 0,
): Promise<any> {
  const doc: Record<string, unknown> = {};
  for (const [k, f] of Object.entries<any>(tables[table].validator.fields)) {
    if (k in fields) doc[k] = fields[k];
    else if (f.isOptional !== "optional")
      doc[k] = await valueFor(ctx, f, made, depth);
  }
  return ctx.db.insert(table, doc);
}

export type Seeded = { table: string; id: string };

export async function seedTree(
  ctx: any,
  nodes: ReadonlyArray<PurgeNode>,
  parent: any,
  made: Map<string, any>,
  out: Seeded[],
): Promise<void> {
  for (const node of nodes) {
    const value = node.value(parent);
    if (value === undefined || value === null) continue;
    const id = await row(ctx, node.table, { [node.field]: value }, made);
    out.push({ table: node.table, id: String(id) });
    if (node.children)
      await seedTree(ctx, node.children, await ctx.db.get(id), made, out);
  }
}

export const left = (t: any, seeded: Seeded[]) =>
  t.run(async (ctx: any) => {
    const alive: string[] = [];
    for (const s of seeded) if (await ctx.db.get(s.id)) alive.push(s.table);
    return alive;
  });

export async function setup() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const user = (name: string) =>
      ctx.db.insert("users", {
        name,
        email: `${name.toLowerCase()}@x.dev`,
      } as any);
    const admin = await user("Ada");
    const member = await user("Mo");
    const adminB = await user("Bea");
    const plainAdmin = await user("Cy");
    const plainMember = await user("Di");
    const team = (name: string, regulated: boolean) =>
      ctx.db.insert("teams", {
        name,
        invite_code: name.toUpperCase(),
        created_at: 1,
        ...(regulated ? { policy: { regulated_data: true } } : {}),
      } as any);
    const teamA = await team("Acme Health", true);
    const teamB = await team("Bravo Clinic", true);
    const plain = await team("Plain Co", false);
    const seat = (u: Id<"users">, tm: Id<"teams">, role: "admin" | "member") =>
      ctx.db.insert("team_memberships", {
        user_id: u,
        team_id: tm,
        role,
        joined_at: 1,
      } as any);
    await seat(admin, teamA, "admin");
    await seat(member, teamA, "member");
    await seat(adminB, teamB, "admin");
    await seat(plainAdmin, plain, "admin");
    await seat(plainMember, plain, "member");
    return {
      admin,
      member,
      adminB,
      plainAdmin,
      plainMember,
      teamA,
      teamB,
      plain,
    };
  });
  const as = (u: Id<"users">) => t.withIdentity({ subject: `${u}|session` });
  return { t, ...ids, as };
}

export async function conversation(
  t: any,
  user: Id<"users">,
  team: Id<"teams">,
  extra: Record<string, unknown> = {},
): Promise<Id<"conversations">> {
  return t.run((ctx: any) =>
    ctx.db.insert("conversations", {
      user_id: user,
      team_id: team,
      agent_type: "claude_code",
      session_id: crypto.randomUUID(),
      started_at: 1,
      updated_at: 1,
      message_count: 0,
      status: "completed",
      title: "Intake notes",
      ...extra,
    }),
  );
}

export async function drain(
  t: any,
  find: (ctx: any) => Promise<any>,
): Promise<any> {
  for (let i = 0; i < 600; i++) {
    await new Promise((r) => setTimeout(r, 15));
    await t.finishInProgressScheduledFunctions();
    const d = await t.run(find);
    if (d?.status === "done") return d;
  }
  throw new Error("delete did not finish");
}

export const deletionOf =
  (kind: Doc<"data_deletions">["kind"], target: string) => (ctx: QueryCtx) =>
    ctx.db
      .query("data_deletions")
      .withIndex("by_target", (q) => q.eq("kind", kind).eq("target_id", target))
      .first();
