import type { api } from "@codecast/convex/convex/_generated/api";
import type { FunctionReturnType } from "convex/server";

export const MAX_SYNC_HEAD_SCOPES = 64;

export type ScopeHead = { scope_key: string; position: number; floor: number };

export type HeadsReply = FunctionReturnType<typeof api.syncLog.getHeads>;

export function readScopeHeads(
  scopes: readonly string[],
  reply: HeadsReply | null | undefined,
): {
  authState: "unknown" | "unauthenticated" | "authenticated";
  heads: ScopeHead[];
} {
  if (!reply || !Number.isSafeInteger(reply.v) || reply.v < 1)
    return { authState: "unknown", heads: [] };
  if (reply.a === 0) return { authState: "unauthenticated", heads: [] };
  if (
    reply.a !== 1 ||
    !Array.isArray(reply.h) ||
    reply.h.length !== scopes.length
  )
    return { authState: "unknown", heads: [] };
  const heads = reply.h.flatMap((head, i) =>
    head ? [{ scope_key: scopes[i], position: head[0], floor: head[1] }] : [],
  );
  return { authState: "authenticated", heads };
}
