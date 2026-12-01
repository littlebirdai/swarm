import { getAuthUserId } from "@convex-dev/auth/server";
import type { QueryCtx } from "./_generated/server";
import { heldKeysFor } from "./lib/accessKeys";
import { canReadSyncScope } from "./lib/interestScopes";

export const SNAPSHOT_PROTOCOL = 1;

export type ScopeRequest = {
  scope_key: string;
  v: number;
  attempt: string;
};

export async function authorizeScopeRead(ctx: QueryCtx, args: ScopeRequest) {
  if (args.attempt.length > 128)
    throw new Error("Scope attempt exceeds 128 characters");
  const userId = await getAuthUserId(ctx);
  if (!userId)
    return { status: "unauthenticated", attempt: args.attempt } as const;
  const heldKeys = await heldKeysFor(ctx, userId);
  if (!(await canReadSyncScope(ctx, userId, heldKeys, args.scope_key)))
    return { status: "revoked", attempt: args.attempt } as const;
  if (args.v !== SNAPSHOT_PROTOCOL) return restartScopeRead(args.attempt);
  return { userId, heldKeys };
}

export function restartScopeRead(attempt: string) {
  return { status: "restart", v: SNAPSHOT_PROTOCOL, attempt } as const;
}

export function isPosition(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
