import type { api } from "@codecast/convex/convex/_generated/api";
import type { FunctionReturnType } from "convex/server";

export const MAX_SYNC_HEAD_SCOPES = 64;

export type ScopeHead = { scope_key: string; position: number; floor: number };

export type HeadsReply = FunctionReturnType<typeof api.syncLog.getHeads>;

export type ScopeHeadsWake = {
  scopes: readonly string[];
  authState: "unknown" | "unauthenticated" | "authenticated";
  v: number | null;
  heads: ScopeHead[];
};

export function readScopeHeads(
  scopes: readonly string[],
  reply: HeadsReply | null | undefined,
): ScopeHeadsWake {
  if (!reply || !Number.isSafeInteger(reply.v) || reply.v < 1)
    return { scopes, authState: "unknown", v: null, heads: [] };
  if (reply.a === 0)
    return { scopes, authState: "unauthenticated", v: reply.v, heads: [] };
  if (
    reply.a !== 1 ||
    !Array.isArray(reply.h) ||
    reply.h.length !== scopes.length
  )
    return { scopes, authState: "unknown", v: reply.v, heads: [] };
  const heads = reply.h.flatMap((head, i) =>
    head ? [{ scope_key: scopes[i], position: head[0], floor: head[1] }] : [],
  );
  return { scopes, authState: "authenticated", v: reply.v, heads };
}

export type InlineScopeRange = NonNullable<
  NonNullable<Extract<HeadsReply, { a: 1 }>["e"]>[number]
>;

export function readInlineRanges(
  scopes: readonly string[],
  reply: HeadsReply | null | undefined,
): Map<string, InlineScopeRange> {
  const ranges = new Map<string, InlineScopeRange>();
  if (!reply || reply.a !== 1 || !("e" in reply) || !Array.isArray(reply.e))
    return ranges;
  if (reply.e.length !== scopes.length) return ranges;
  reply.e.forEach((range, i) => {
    if (range) ranges.set(scopes[i], range);
  });
  return ranges;
}
