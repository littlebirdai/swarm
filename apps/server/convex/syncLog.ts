import { headFor } from "./lib/sync-head.state";
import { v } from "convex/values";
import { query } from "./_generated/server";
import { getAuthUserId } from "@convex-dev/auth/server";
import { heldKeysFor } from "./lib/accessKeys";
import { canReadSyncScope, resolveHeadsScopes } from "./lib/interestScopes";
import {
  readInlineRange,
  readRangePage,
  type InlineRange,
} from "./lib/sync-range.reads";
import { readScopeSettle } from "./lib/scope-settle.reads";
import { readScopeSnapshot } from "./lib/scope-snapshot.reads";
import { SNAPSHOT_PROTOCOL } from "./lib/scope-protocol.rules";

export const getHeads = query({
  args: {
    scopes: v.array(v.string()),
    from: v.optional(v.array(v.union(v.number(), v.null()))),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return { a: 0 as const, v: SNAPSHOT_PROTOCOL, h: [] };
    const { scopes, heldKeys } = await resolveHeadsScopes(
      ctx,
      userId,
      args.scopes,
    );
    const heads = new Map<string, ReturnType<typeof headFor>>();
    const h = await Promise.all(
      scopes.map(async (scope): Promise<[number, number] | null> => {
        if (scope === null) return null;
        let read = heads.get(scope);
        if (!read) {
          read = headFor(ctx.db, scope);
          heads.set(scope, read);
        }
        const head = await read;
        return [head?.position ?? 0, head?.floor ?? 0];
      }),
    );
    const from = args.from;
    if (!from || from.length !== scopes.length)
      return { a: 1 as const, v: SNAPSHOT_PROTOCOL, h };
    const viewer = { userId: String(userId), heldKeys };
    const inlineReads = new Map<string, ReturnType<typeof readInlineRange>>();
    const e = await Promise.all(
      scopes.map(async (scope, i): Promise<InlineRange | null> => {
        const cursor = from[i];
        const head = h[i];
        if (scope === null || cursor === null || !head) return null;
        const key = `${scope}\0${cursor}`;
        let read = inlineReads.get(key);
        if (!read) {
          read = readInlineRange(
            ctx.db,
            scope,
            cursor,
            { position: head[0], floor: head[1] },
            viewer,
          );
          inlineReads.set(key, read);
        }
        return read;
      }),
    );
    return { a: 1 as const, v: SNAPSHOT_PROTOCOL, h, e };
  },
});

export const getRange = query({
  args: {
    scope_key: v.string(),
    from: v.number(),
    limit: v.optional(v.number()),
    cargo: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return { status: "unauthenticated" } as const;
    const heldKeys = await heldKeysFor(ctx, userId);
    if (!(await canReadSyncScope(ctx, userId, heldKeys, args.scope_key)))
      return {
        actions: [],
        nextFrom: args.from,
        hasMore: false,
        authorized: false,
      };
    return readRangePage(
      ctx.db,
      args.scope_key,
      args.from,
      args.limit,
      { userId: String(userId), heldKeys },
      { cargo: !!args.cargo },
    );
  },
});

const scopeRequest = {
  scope_key: v.string(),
  v: v.number(),
  attempt: v.string(),
};

export const scopeSnapshot = query({
  args: { ...scopeRequest, after: v.any() },
  handler: readScopeSnapshot,
});

export const scopeSettle = query({
  args: { ...scopeRequest, anchor: v.number(), from: v.number() },
  handler: readScopeSettle,
});

export { CHURN_ONLY_FIELDS, PAYLOAD_DENYLIST } from "./lib/sync-log.state";
