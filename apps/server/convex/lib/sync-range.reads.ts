import { authorizedFor } from "./accessKeys";
import { CHANNEL_ENTITIES } from "./channel-sync.rules";
import { wireBytes } from "./convex-wire.bytes";
import { stripRedundantHomeScope } from "./home-scope.derivation";
import { headFor } from "./sync-head.state";
import {
  isLifecycleEntity,
  type SyncScopeKey,
  type SyncOp,
} from "./sync-log.state";

const DEFAULT_RANGE_LIMIT = 500;

// The post-auth body of getRange, extracted so the floor/resync and paging
// contract is unit-testable against a fake db (design D11).
export type RangeAction = {
  position: number;
  parent_id?: string;
  entity_type: string;
  entity_id: string;
  op: SyncOp;
  patch?: Record<string, any>;
  unset?: string[];
  full?: boolean;
  partial?: boolean;
  omitted?: string[];
};

// Per-caller projection (E4): the row as written for a reader who may see its
// cargo; a bare `delete` for one who may not. A row with no stamp ships no
// cargo (fail closed — the client falls back to byIds). Cargo rides only when
// the caller opted in. The caller's held keys are the same vocabulary as
// workspace keys (user:<id> plus every team:<id> membership).
export function projectAction(
  row: any,
  viewer: { userId: string; heldKeys: ReadonlySet<string> } | undefined,
  includeCargo: boolean = true,
): RangeAction {
  const base = {
    position: row.position,
    entity_type: row.entity_type,
    entity_id: row.entity_id,
    ...(row.parent_id ? { parent_id: row.parent_id } : {}),
  };
  if (row.op !== "upsert") return { ...base, op: row.op };
  if (!row.access_owner) return { ...base, op: "upsert" };
  const channel = CHANNEL_ENTITIES.has(row.entity_type);
  const denied = channel
    ? row.access_key !== row.scope_key
    : row.entity_type === "ext_rows"
      ? viewer && !(row.access_key && viewer.heldKeys.has(row.access_key))
      : viewer && !authorizedFor(row, viewer.userId, viewer.heldKeys);
  if (denied) {
    return { ...base, op: "delete" };
  }
  if (!includeCargo) return { ...base, op: "upsert" };
  return {
    ...base,
    op: "upsert",
    ...(row.patch !== undefined
      ? {
          patch: stripRedundantHomeScope(row.entity_type, row.patch, row.unset),
        }
      : {}),
    ...(row.unset ? { unset: row.unset } : {}),
    ...(row.full ? { full: true } : {}),
    ...(row.partial ? { partial: true } : {}),
    ...(row.omitted ? { omitted: row.omitted } : {}),
  };
}

// Range pages are bounded by BYTES as well as rows (review: 500 rows × cargo
// can exceed Convex's return cap). A page closes at the first action that
// would push the serialized page past this; the client resumes from nextFrom.
export const RANGE_PAGE_MAX_BYTES = 1024 * 1024;

export async function readRangePage(
  db: any,
  scopeKey: SyncScopeKey,
  from: number,
  limitArg?: number,
  viewer?: { userId: string; heldKeys: ReadonlySet<string> },
  opts: { cargo?: boolean; head?: { floor?: number } | null } = {},
): Promise<{
  actions: RangeAction[];
  nextFrom: number;
  hasMore: boolean;
  resync?: boolean;
}> {
  const head =
    opts.head !== undefined ? opts.head : await headFor(db, scopeKey);
  if ((head?.floor ?? 0) > from) {
    return { actions: [], nextFrom: from, hasMore: false, resync: true };
  }
  const limit = Math.min(Math.max(limitArg ?? DEFAULT_RANGE_LIMIT, 1), 1000);
  const rows = await db
    .query("sync_actions")
    .withIndex("by_scope_position", (q: any) =>
      q.eq("scope_key", scopeKey).gt("position", from),
    )
    .order("asc")
    .take(limit + 1);
  let page = rows.slice(0, limit);
  let hasMore = rows.length > limit;
  const actions: RangeAction[] = [];
  let bytes = 2;
  const pendingByEntity = await pendingOutboxByEntity(
    db,
    scopeKey,
    page
      .filter((row: any) => !isLifecycleEntity(row.entity_type))
      .map((row: any) => row.entity_id),
  );
  for (let i = 0; i < page.length; i++) {
    const row = page[i];
    const pending = isLifecycleEntity(row.entity_type)
      ? null
      : pendingByEntity.get(row.entity_id);
    const a = pending?.pending
      ? projectAction(
          {
            ...row,
            op: pending.op,
            parent_id: pending.parent_id,
            access_owner: pending.access?.access_owner,
            access_key: pending.access?.access_key,
            access_grants: pending.access?.access_grants,
          },
          viewer,
          false,
        )
      : projectAction(row, viewer, !!opts.cargo);
    const size = wireBytes(a) + Number(i > 0);
    if (actions.length > 0 && bytes + size > RANGE_PAGE_MAX_BYTES) {
      page = page.slice(0, i);
      hasMore = true;
      break;
    }
    bytes += size;
    actions.push(a);
  }
  return {
    actions,
    nextFrom: page.length > 0 ? page[page.length - 1].position : from,
    hasMore,
  };
}

export const PENDING_OUTBOX_BATCH_CAP = 128;

async function pendingOutboxByEntity(
  db: any,
  scopeKey: SyncScopeKey,
  entityIds: string[],
) {
  if (entityIds.length > 2) {
    const rows = await db
      .query("sync_outbox")
      .withIndex("by_scope_pending", (q: any) =>
        q.eq("scope_key", scopeKey).eq("pending", true),
      )
      .take(PENDING_OUTBOX_BATCH_CAP + 1);
    if (rows.length <= PENDING_OUTBOX_BATCH_CAP)
      return new Map<string, any>(rows.map((row: any) => [row.entity_id, row]));
  }
  const byEntity = new Map<string, any>();
  for (const entityId of new Set(entityIds)) {
    const row = await db
      .query("sync_outbox")
      .withIndex("by_scope_entity", (q: any) =>
        q.eq("scope_key", scopeKey).eq("entity_id", entityId),
      )
      .unique();
    if (row) byEntity.set(entityId, row);
  }
  return byEntity;
}

export const INLINE_RANGE_SPAN = 8;
export const INLINE_RANGE_MAX_BYTES = 4096;

export type InlineRange = {
  from: number;
  nextFrom: number;
  actions: RangeAction[];
};

export async function readInlineRange(
  db: any,
  scopeKey: SyncScopeKey,
  from: number,
  head: { position: number; floor: number },
  viewer: { userId: string; heldKeys: ReadonlySet<string> },
): Promise<InlineRange | null> {
  if (
    !Number.isSafeInteger(from) ||
    from < head.floor ||
    head.position <= from ||
    head.position - from > INLINE_RANGE_SPAN
  )
    return null;
  const page = await readRangePage(
    db,
    scopeKey,
    from,
    INLINE_RANGE_SPAN,
    viewer,
    { cargo: true, head },
  );
  if (page.resync || page.hasMore || page.actions.length === 0) return null;
  if (wireBytes(page.actions) > INLINE_RANGE_MAX_BYTES) return null;
  return { from, nextFrom: page.nextFrom, actions: page.actions };
}
