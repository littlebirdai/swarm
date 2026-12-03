import { wireBytes } from "./convex-wire.bytes";
import { headFor } from "./sync-head.state";
import type { QueryCtx } from "../_generated/server";
import {
  authorizeScopeRead,
  isPosition,
  restartScopeRead,
  SNAPSHOT_PROTOCOL,
  type ScopeRequest,
} from "./scope-protocol.rules";
import { isLifecycleEntity, type LifecycleEntity } from "./sync-log.state";
import {
  projectAction,
  readRangePage,
  RANGE_PAGE_MAX_BYTES,
} from "./sync-range.reads";

type Slot = { entity_type: string; entity_id: string };
type PendingSlot = Slot & { op: "upsert" | "delete"; parent_id?: string };
type LifecycleSlot = {
  entity_type: LifecycleEntity;
  entity_id: string;
  events: ("scope_added" | "scope_removed")[];
};

export async function readScopeSettle(
  ctx: QueryCtx,
  args: ScopeRequest & { anchor: number; from: number },
) {
  const access = await authorizeScopeRead(ctx, args);
  if ("status" in access) return access;
  const { scope_key, attempt, anchor, from } = args;
  const head = await headFor(ctx.db, scope_key);
  if (
    !isPosition(anchor) ||
    !isPosition(from) ||
    from < anchor ||
    from > (head?.position ?? 0)
  )
    return restartScopeRead(attempt);
  if ((head?.floor ?? 0) > anchor)
    return { status: "resync", attempt } as const;

  const viewer = { userId: String(access.userId), heldKeys: access.heldKeys };
  const { actions, nextFrom, hasMore } = await readRangePage(
    ctx.db,
    scope_key,
    from,
    200,
    viewer,
    { cargo: true, head: head ?? null },
  );
  const reply = {
    status: "ok",
    v: SNAPSHOT_PROTOCOL,
    attempt,
    actions,
    nextFrom,
  } as const;
  const continued = { ...reply, last: false } as const;
  while (
    actions.length &&
    wireBytes({ ...continued, nextFrom: actions.at(-1)?.position ?? from }) >
      RANGE_PAGE_MAX_BYTES
  ) {
    actions.pop();
  }
  if (
    hasMore ||
    actions.at(-1)?.position !== (nextFrom === from ? undefined : nextFrom)
  )
    return { ...continued, nextFrom: actions.at(-1)?.position ?? from };
  const slots = await ctx.db
    .query("sync_outbox")
    .withIndex("by_scope_pending", (q) =>
      q.eq("scope_key", scope_key).eq("pending", true),
    )
    .take(501);
  if (slots.length > 500) return { status: "busy", attempt } as const;
  const pending: PendingSlot[] = [];
  const lifecycle: LifecycleSlot[] = [];
  for (const slot of slots) {
    const identity = {
      entity_type: slot.entity_type,
      entity_id: slot.entity_id,
    };
    if (isLifecycleEntity(slot.entity_type)) {
      const events = (slot.events ?? [])
        .map((event) => event.op)
        .filter(
          (op): op is "scope_added" | "scope_removed" =>
            op === "scope_added" || op === "scope_removed",
        );
      if (events.length)
        lifecycle.push({ ...identity, entity_type: slot.entity_type, events });
    } else {
      const { op } = projectAction({ ...slot, ...slot.access }, viewer, false);
      if (op !== "upsert" && op !== "delete") continue;
      pending.push({
        ...identity,
        op,
        ...(slot.parent_id ? { parent_id: slot.parent_id } : {}),
      });
    }
  }
  const final = {
    ...reply,
    last: true,
    pending,
    lifecycle,
    head: head?.position ?? 0,
  } as const;
  if (wireBytes(final) <= RANGE_PAGE_MAX_BYTES) return final;
  if (actions.length) return continued;
  return { status: "busy", attempt } as const;
}
