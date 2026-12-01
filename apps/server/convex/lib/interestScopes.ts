import type { Id } from "../_generated/dataModel";
import type { ChangeScope } from "../changeLog";
import { accessStampFor, authorizedFor, heldKeysFor } from "./accessKeys";
import { canReadChannel } from "../chatAccess";

export const MAX_HEADS_SCOPES = 64;

export function addHomeScope(
  scopes: string[],
  scope: ChangeScope,
  ownerScopeKey: string,
): void {
  if (
    typeof scope.home_scope !== "string" ||
    !scope.home_scope ||
    scopes.includes(scope.home_scope)
  ) {
    return;
  }
  const ws = scope.workspace;
  const isTeam = typeof ws === "string" && ws.startsWith("team:");
  if (isTeam || scope.home_scope === ownerScopeKey) {
    scopes.push(scope.home_scope);
  }
}

export async function canReadSyncScope(
  ctx: { db: any },
  userId: Id<"users">,
  heldKeys: ReadonlySet<string>,
  scopeKey: string,
): Promise<boolean> {
  if (!userId || !scopeKey) return false;
  if (heldKeys.has(scopeKey)) return true;
  const uid = String(userId);
  if (scopeKey.startsWith("dir:")) {
    const dirTeamId = ctx.db.normalizeId("teams", scopeKey.slice(4));
    if (!dirTeamId) return false;
    return heldKeys.has(`team:${dirTeamId}`);
  }
  if (scopeKey.startsWith("project:")) {
    const pid = ctx.db.normalizeId("projects", scopeKey.slice(8));
    const project = pid ? await ctx.db.get(pid) : null;
    if (!project) return false;
    return authorizedFor(
      await accessStampFor(ctx, "projects", project),
      uid,
      heldKeys,
    );
  }
  if (scopeKey.startsWith("channel:")) {
    const chId = ctx.db.normalizeId("chat_channels", scopeKey.slice(8));
    const channel = chId ? await ctx.db.get(chId) : null;
    return canReadChannel(
      ctx,
      userId,
      (teamId) => heldKeys.has(`team:${teamId}`),
      channel,
    );
  }
  return false;
}

export async function resolveHeadsScopes(
  ctx: { db: any },
  userId: Id<"users">,
  requestedScopes: string[],
): Promise<{ heldKeys: Set<string>; scopes: Array<string | null> }> {
  if (requestedScopes.length > MAX_HEADS_SCOPES) {
    throw new Error(`Too many sync scopes requested (max ${MAX_HEADS_SCOPES})`);
  }
  const heldKeys = await heldKeysFor(ctx, userId);
  const decisions = new Map<string, Promise<boolean>>();
  const scopes = await Promise.all(
    requestedScopes.map(async (scope) => {
      let allowed = decisions.get(scope);
      if (!allowed) {
        allowed = canReadSyncScope(ctx, userId, heldKeys, scope);
        decisions.set(scope, allowed);
      }
      return (await allowed) ? scope : null;
    }),
  );
  return { heldKeys, scopes };
}
