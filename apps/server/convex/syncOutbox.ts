import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { internalMutation, internalQuery, query } from "./functions";
import {
  appendSyncAction,
  isLifecycleEntity,
  reserveSyncPositions,
  syncLogDisabled,
} from "./lib/sync-log.state";
import type { Id } from "./_generated/dataModel";
import { heldKeysFor } from "./lib/accessKeys";
import { canReadSyncScope } from "./lib/interestScopes";
import { pendingJob } from "./lib/pendingJob";
import type { DatabaseReader } from "./_generated/server";
import { scheduleDrain } from "./syncOutboxWriter";

export async function drainSyncOutbox(ctx: any, id: string) {
  if (syncLogDisabled()) return;
  const first = await ctx.db.get(id);
  if (!first?.pending) return;
  const rows = await ctx.db
    .query("sync_outbox")
    .withIndex("by_scope_pending", (q: any) =>
      q.eq("scope_key", first.scope_key).eq("pending", true),
    )
    .take(32);
  const batch = rows.map((row: any) => ({
    row,
    events: isLifecycleEntity(row.entity_type)
      ? (row.events ?? []).slice(0, 32)
      : null,
  }));
  const reserved = batch.reduce(
    (sum: number, { events }: { events: any[] | null }) =>
      sum + (events ? events.length : 1),
    0,
  );
  let nextPosition =
    reserved > 0
      ? await reserveSyncPositions(
          ctx.db,
          first.scope_key,
          reserved,
          Date.now(),
        )
      : 0;
  for (const { row, events } of batch) {
    let deliveredRevision = row.revision;
    let remaining;
    let position = row.position;
    if (events) {
      for (const event of events) {
        position = nextPosition++;
        await appendSyncAction(
          ctx.db,
          null,
          row.scope_key,
          row.entity_type,
          row.entity_id,
          event.op,
          { position },
        );
        deliveredRevision = event.revision;
      }
      remaining = row.events?.slice(events.length);
    } else {
      position = nextPosition++;
      await appendSyncAction(
        ctx.db,
        null,
        row.scope_key,
        row.entity_type,
        row.entity_id,
        row.op,
        {
          cargo: row.cargo,
          parent_id: row.parent_id,
          access: async () => row.access ?? null,
          position,
        },
      );
    }
    const pending = !!remaining?.length;
    await ctx.db.patch(row._id, {
      delivered_revision: deliveredRevision,
      position,
      pending,
      cargo: undefined,
      access: undefined,
      events: pending ? remaining : undefined,
      drain_job: pending ? row.drain_job : undefined,
    });
    // Another save's drain for a slot this pass delivered would wake to find
    // nothing: cancel it. The running drain is the one scheduled for `id`.
    if (!pending && row._id !== id && (await pendingJob(ctx, row.drain_job)))
      await ctx.scheduler.cancel(row.drain_job);
  }
  // One follow-up for the scope, which also covers a lifecycle slot whose
  // events ran past this pass's cap: it is still pending. A slot whose own
  // drain is still waiting already has one.
  const next = await ctx.db
    .query("sync_outbox")
    .withIndex("by_scope_pending", (q: any) =>
      q.eq("scope_key", first.scope_key).eq("pending", true),
    )
    .first();
  if (next && (next._id === id || !(await pendingJob(ctx, next.drain_job))))
    await scheduleDrain(ctx, next._id);
}

export const drain = internalMutation({
  args: { id: v.id("sync_outbox") },
  handler: async (ctx, { id }) => drainSyncOutbox(ctx, id),
});

export const recover = internalMutation({
  args: {},
  handler: async (ctx) => {
    if (syncLogDisabled()) return;
    const rows = await ctx.db
      .query("sync_outbox")
      .withIndex("by_pending", (q) => q.eq("pending", true))
      .take(100);
    // A scope with a drain still waiting needs no other; one runs late when
    // the scheduler is behind, and a new one every minute only adds to that.
    const waiting = new Set<string>();
    for (const row of rows)
      if (await pendingJob(ctx, row.drain_job)) waiting.add(row.scope_key);
    for (const row of rows) {
      if (waiting.has(row.scope_key)) continue;
      waiting.add(row.scope_key);
      await scheduleDrain(ctx, row._id);
    }
  },
});

function pendingOutboxRows(db: DatabaseReader) {
  return db
    .query("sync_outbox")
    .withIndex("by_pending", (q) => q.eq("pending", true));
}

function pendingAgeMs(oldest: { updated_at: number } | null | undefined) {
  return oldest ? Date.now() - oldest.updated_at : 0;
}

export const oldestPendingAge = internalQuery({
  args: {},
  handler: async (ctx) => pendingAgeMs(await pendingOutboxRows(ctx.db).first()),
});

export const status = internalQuery({
  args: {},
  handler: async (ctx) => {
    const pending = await pendingOutboxRows(ctx.db).take(1001);
    return {
      pending: pending.length,
      truncated: pending.length === 1001,
      oldestAgeMs: pendingAgeMs(pending[0]),
    };
  },
});

export async function readDeliveryReceipts(
  db: any,
  receipts: Array<{ id: string; revision: number }>,
  heldKeys: ReadonlySet<string>,
  userId?: Id<"users">,
) {
  return Promise.all(
    receipts.slice(0, 100).map(async ({ id, revision }) => {
      const row = await db.get(id);
      const allowed =
        !!row &&
        (heldKeys.has(row.scope_key) ||
          (!!userId &&
            (await canReadSyncScope({ db }, userId, heldKeys, row.scope_key))));
      if (!allowed) return { id, revision, revoked: true as const };
      return {
        id,
        revision: row.delivered_revision,
        scope_key: row.scope_key,
        position: row.position,
      };
    }),
  );
}

export const getReceipts = query({
  args: {
    receipts: v.array(
      v.object({ id: v.id("sync_outbox"), revision: v.number() }),
    ),
  },
  handler: async (ctx, { receipts }) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    return readDeliveryReceipts(
      ctx.db,
      receipts,
      new Set(await heldKeysFor(ctx, userId)),
      userId,
    );
  },
});
