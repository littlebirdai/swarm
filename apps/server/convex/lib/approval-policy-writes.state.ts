import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";

type Table = "permission_rules" | "team_memberships";

export function withApprovalPolicyWrites(
  db: MutationCtx["db"],
  scheduler: MutationCtx["scheduler"],
  rawDb: MutationCtx["db"],
) {
  if (typeof rawDb.normalizeId !== "function") return db;
  const versionWrites = new Map<Id<"users">, Promise<void>>();
  const updateVersion = (userId: Id<"users">) => {
    const previous = versionWrites.get(userId);
    const update = (previous ?? Promise.resolve()).then(async () => {
      const user = await db.get(userId);
      if (!user) return;
      await db.patch(userId, {
        approval_policy_version: (user.approval_policy_version ?? 0) + 1,
      });
      if (previous) return;
      await scheduler.runAfter(0, internal.approvalDecisions.recheckOpen, {
        target: { scope: "user", id: userId },
        phase: "cards",
        cursor: null,
      });
    });
    versionWrites.set(userId, update);
    return update;
  };

  const ownerBefore = async (id: string, membership: boolean) => {
    const rule = rawDb.normalizeId("permission_rules", id);
    if (rule) return (await db.get(rule))?.user_id;
    const member = membership && rawDb.normalizeId("team_memberships", id);
    if (member) return (await db.get(member))?.user_id;
  };

  function targetId(args: readonly unknown[], overloadLength: number) {
    const id = args[args.length === overloadLength ? 1 : 0];
    return typeof id === "string" ? id : null;
  }

  return {
    ...db,
    insert: async (...args: any[]) => {
      const [table, row] = args;
      const result = await (db.insert as any)(...args);
      if (
        (table as Table) === "permission_rules" ||
        (table as Table) === "team_memberships"
      ) {
        await updateVersion(row.user_id);
      }
      return result;
    },
    patch: async (...args: any[]) => {
      const id = targetId(args, 3);
      const owner = id ? await ownerBefore(id, false) : undefined;
      const result = await (db.patch as any)(...args);
      if (owner) await updateVersion(owner);
      if (owner && args.at(-1)?.user_id && args.at(-1).user_id !== owner)
        await updateVersion(args.at(-1).user_id);
      return result;
    },
    replace: async (...args: any[]) => {
      const id = targetId(args, 3);
      const owner = id ? await ownerBefore(id, false) : undefined;
      const result = await (db.replace as any)(...args);
      if (owner) await updateVersion(owner);
      if (owner && args.at(-1)?.user_id && args.at(-1).user_id !== owner)
        await updateVersion(args.at(-1).user_id);
      return result;
    },
    delete: async (...args: any[]) => {
      const id = targetId(args, 2);
      const owner = id ? await ownerBefore(id, true) : undefined;
      const result = await (db.delete as any)(...args);
      if (owner) await updateVersion(owner);
      return result;
    },
  };
}
