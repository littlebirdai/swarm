import type { Id } from "../_generated/dataModel";
import { PAYLOAD_DENYLIST } from "../sync-log-state";
import { listLiveManagedSessions } from "./liveSessions";

export function scopePlanEnricher(ctx: { db: any }, userId: Id<"users">) {
  let activeTaskIds: Promise<Set<string>> | undefined;
  return async (plans: any[]) => {
    if (!plans.length) return [];
    activeTaskIds ??= activeTaskIdsForPlans(ctx, userId);
    return plansWithLiveness(plans, await activeTaskIds).map((plan) =>
      Object.fromEntries(
        Object.entries(plan).filter(
          ([key]) => !PAYLOAD_DENYLIST.plans.has(key),
        ),
      ),
    );
  };
}

export async function enrichPlansWithLiveness(
  ctx: any,
  userId: Id<"users">,
  plans: any[],
) {
  return plansWithLiveness(plans, await activeTaskIdsForPlans(ctx, userId));
}

async function activeTaskIdsForPlans(ctx: { db: any }, userId: Id<"users">) {
  const liveSessions = (await listLiveManagedSessions(ctx, userId)).filter(
    (s) => s.conversation_id,
  );
  const activeTaskIds = new Set<string>();
  const liveConvs = await Promise.all(
    liveSessions.map((s: any) => ctx.db.get(s.conversation_id!)),
  );
  for (const conv of liveConvs) {
    if (conv && (conv as any).active_task_id) {
      activeTaskIds.add((conv as any).active_task_id.toString());
    }
  }
  return activeTaskIds;
}

function plansWithLiveness(plans: any[], activeTaskIds: Set<string>) {
  return plans.map((p: any) => {
    const taskIds = (p.task_ids || []).map((id: any) => id.toString());
    const activeAgents = taskIds.filter((id: string) =>
      activeTaskIds.has(id),
    ).length;
    return { ...p, active_agents: activeAgents };
  });
}
