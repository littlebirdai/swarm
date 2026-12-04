import { flushAccessChanges } from "./lib/nesting-access-flush.state";
import {
  mutation as rawMutation,
  internalMutation as rawInternalMutation,
} from "./_generated/server";
import { makeChangeTrackedDb } from "./changeLog";
import { makePrincipalViewTrackedDb } from "./principalViewRevisions";
import {
  makeSyncAckCollector,
  type SyncAckPosition,
} from "./lib/sync-log.state";
import { attachSyncOutbox } from "./syncOutboxWriter";
import { makeLifecycleEventDb } from "./lifecycleEvents";
import { makeSessionStartsDb } from "./lib/sessionStarts";
import { withApprovalPolicyWrites } from "./lib/approval-policy-writes.state";
import { makeWellFormedDb } from "./lib/wellFormed";

const SYNC_ACK = Symbol.for("codecast.syncAckCollector");

function withChangeLog(ctx: any): any {
  // Compose both infrastructural write boundaries. The principal-view wrapper
  // is outermost so it observes the final domain transition; its local head
  // writes flow through the change-feed wrapper but are intentionally untracked.
  const collector = makeSyncAckCollector();
  attachSyncOutbox(ctx, collector);
  // The lifecycle trail (lifecycleEvents.ts) is outermost: it sees each write
  // as the mutation asked for it, and records through the raw db.
  const tracked = makePrincipalViewTrackedDb(
    makeChangeTrackedDb(ctx.db, collector),
  );
  // session_starts follows conversation writes beneath it (lib/sessionStarts.ts).
  // Outermost of all: every layer beneath sees only well-formed strings (lib/wellFormed.ts).
  const wrapped: any = {
    ...ctx,
    db: withApprovalPolicyWrites(
      makeWellFormedDb(
        makeLifecycleEventDb(makeSessionStartsDb(tracked, ctx.db), ctx.db),
      ),
      ctx.scheduler,
      ctx.db,
    ),
  };
  wrapped[SYNC_ACK] = collector;
  return wrapped;
}

// The sync-log positions appended so far in this mutation's transaction. Empty
// for a ctx that did not come through the wrapped builders (e.g. raw tests).
export function syncAckPositions(ctx: any): SyncAckPosition[] {
  return ctx?.[SYNC_ACK]?.positions ?? [];
}

export function syncAckReceipts(ctx: any) {
  return ctx?.[SYNC_ACK]?.receipts ?? [];
}

function wrapDefinition(def: any): any {
  const handler = typeof def === "function" ? def : def.handler;
  const wrapped = async (ctx: any, args: any) => {
    const tracked = withChangeLog(ctx);
    const result = await handler(tracked, args);
    await flushAccessChanges(tracked);
    return result;
  };
  return typeof def === "function" ? wrapped : { ...def, handler: wrapped };
}

// Same call signatures as the generated builders (swarm preserves the rich
// validator/typing surface; the runtime wrapper only swaps ctx.db).
export const mutation = ((def: any) =>
  rawMutation(wrapDefinition(def))) as typeof rawMutation;
export const internalMutation = ((def: any) =>
  rawInternalMutation(wrapDefinition(def))) as typeof rawInternalMutation;

// Re-export the rest of the builder surface so a writer file imports its whole
// toolkit from "./functions" with a single path swap — and so anything that
// later imports from here gets the change-tracking mutation by default. Only
// mutation/internalMutation above are wrapped; the rest are plain pass-throughs
// (queries and actions have no ctx.db to intercept).
export {
  query,
  internalQuery,
  action,
  internalAction,
} from "./_generated/server";
export type { QueryCtx, MutationCtx, ActionCtx } from "./_generated/server";
