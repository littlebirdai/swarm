import {
  extractScopeCandidates,
  extractViewScopes,
  purgeUnheldScopeRowsInDraft,
  revokeScopeRowsInDraft,
  type PurgeTarget,
} from "../scope-subscription-candidates";

export type ScopeLifecycleState =
  | "not_subscribed"
  | "subscribing"
  | "backfilling"
  | "live"
  | "evicted"
  | "revoked"
  | "resubscribing";

export type ChunkAuthState = "unknown" | "unauthenticated" | "authenticated";

export type ScopeMachineEntry = {
  state: ScopeLifecycleState;
  cursor: number | null;
  appliedPosition: number;
  tombstoned: boolean;
  denyUntil: number | null;
};

export type ScopeTransitionEvent =
  | { type: "SUBSCRIBE"; now: number; accessRestored?: boolean }
  | {
      type: "HEAD_RECEIVED";
      authState: ChunkAuthState;
      headPosition: number;
    }
  | {
      type: "RANGE_APPLIED";
      authorized: boolean;
      appliedPosition: number;
      headPosition: number;
      now?: number;
      denyTtlMs?: number;
    }
  | { type: "RANGE_REFUSED"; now: number; denyTtlMs: number }
  | {
      type: "SCOPE_MISSING_IN_SWEEP";
      authState: ChunkAuthState;
      now: number;
      denyTtlMs: number;
    }
  | { type: "HEADS_UNAUTHENTICATED"; authState: "unauthenticated" | "unknown" }
  | { type: "EVICT_LOCAL" }
  | { type: "CLEAR_DENIAL" }
  | { type: "SIGN_OUT" }
  | { type: "LEGACY_TEAM_CURSOR_FOUND"; legacyKey: string }
  | { type: "LATE_COMMIT" };

export type ScopeTransitionEffect =
  | { type: "SUBSCRIBE_HEADS" }
  | { type: "FETCH_RANGE"; from: number }
  | { type: "STAMP_CURSOR"; position: number }
  | { type: "EVICT_SCOPE_AND_DETAILS" }
  | { type: "PURGE_SCOPE_AND_DETAILS"; ignorePins: true }
  | { type: "PLANT_TOMBSTONE" }
  | { type: "CLEAR_TOMBSTONE" }
  | { type: "REPLICATE_REVOCATION" }
  | { type: "DELETE_LEGACY_TEAM_CURSOR"; legacyKey: string }
  | { type: "VETO_COMMIT" };

export type ScopeTransitionResult = {
  next: ScopeMachineEntry;
  effects: ScopeTransitionEffect[];
};

export const INITIAL_SCOPE_ENTRY: ScopeMachineEntry = {
  state: "not_subscribed",
  cursor: null,
  appliedPosition: 0,
  tombstoned: false,
  denyUntil: null,
};

function isActiveScopeState(state: ScopeLifecycleState): boolean {
  return (
    state === "subscribing" ||
    state === "resubscribing" ||
    state === "backfilling" ||
    state === "live"
  );
}

export function resolveChunkAuthState(
  response: { a?: number; authenticated?: boolean } | undefined | null,
): ChunkAuthState {
  if (!response) return "unknown";
  if (response.a === 1 || response.authenticated === true)
    return "authenticated";
  if (response.a === 0 || response.authenticated === false)
    return "unauthenticated";
  return "unknown";
}

export function shouldSweepChunk(authState: ChunkAuthState): boolean {
  return authState === "authenticated";
}

function revokeTransition(
  now: number,
  denyTtlMs: number,
): ScopeTransitionResult {
  return {
    next: {
      state: "revoked",
      cursor: null,
      appliedPosition: 0,
      tombstoned: true,
      denyUntil: now + denyTtlMs,
    },
    effects: [
      { type: "PURGE_SCOPE_AND_DETAILS", ignorePins: true },
      { type: "PLANT_TOMBSTONE" },
      { type: "REPLICATE_REVOCATION" },
    ],
  };
}

export function transitionScopeState(
  entry: ScopeMachineEntry,
  event: ScopeTransitionEvent,
): ScopeTransitionResult {
  switch (event.type) {
    case "SIGN_OUT": {
      if (
        entry.state === "not_subscribed" &&
        entry.cursor === null &&
        entry.appliedPosition === 0 &&
        !entry.tombstoned &&
        entry.denyUntil === null
      ) {
        return { next: entry, effects: [] };
      }
      return { next: INITIAL_SCOPE_ENTRY, effects: [] };
    }

    case "CLEAR_DENIAL": {
      if (
        entry.state !== "revoked" &&
        !entry.tombstoned &&
        entry.denyUntil === null
      ) {
        return { next: entry, effects: [] };
      }
      return {
        next: {
          state: entry.state === "revoked" ? "not_subscribed" : entry.state,
          cursor: entry.cursor,
          appliedPosition: entry.appliedPosition,
          tombstoned: false,
          denyUntil: null,
        },
        effects: [{ type: "CLEAR_TOMBSTONE" }],
      };
    }

    case "LEGACY_TEAM_CURSOR_FOUND": {
      return {
        next: {
          ...entry,
          cursor: null,
          appliedPosition: 0,
        },
        effects: [
          { type: "DELETE_LEGACY_TEAM_CURSOR", legacyKey: event.legacyKey },
        ],
      };
    }

    case "SUBSCRIBE": {
      if (entry.state === "not_subscribed") {
        return {
          next: {
            ...entry,
            state: "subscribing",
          },
          effects: [{ type: "SUBSCRIBE_HEADS" }],
        };
      }
      if (entry.state === "evicted") {
        return {
          next: {
            ...entry,
            state: "resubscribing",
            cursor: null,
            appliedPosition: 0,
          },
          effects: [{ type: "SUBSCRIBE_HEADS" }],
        };
      }
      if (entry.state === "revoked") {
        const denyElapsed =
          entry.denyUntil === null || event.now >= entry.denyUntil;
        if (!denyElapsed && !event.accessRestored) {
          return { next: entry, effects: [] };
        }
        return {
          next: {
            ...entry,
            state: "resubscribing",
            cursor: null,
            appliedPosition: 0,
            denyUntil: null,
          },
          effects: [{ type: "SUBSCRIBE_HEADS" }],
        };
      }
      return { next: entry, effects: [] };
    }

    case "HEADS_UNAUTHENTICATED": {
      return { next: entry, effects: [] };
    }

    case "HEAD_RECEIVED": {
      if (event.authState !== "authenticated") {
        return { next: entry, effects: [] };
      }
      if (!isActiveScopeState(entry.state)) {
        return { next: entry, effects: [] };
      }
      const effects: ScopeTransitionEffect[] = [];
      let tombstoned = entry.tombstoned;
      if (tombstoned) {
        tombstoned = false;
        effects.push({ type: "CLEAR_TOMBSTONE" });
      }
      if (entry.cursor === null) {
        if (event.headPosition > 0) {
          effects.push({ type: "FETCH_RANGE", from: 0 });
          if (
            entry.state === "backfilling" &&
            !entry.tombstoned &&
            entry.denyUntil === null
          ) {
            return { next: entry, effects };
          }
          return {
            next: {
              ...entry,
              state: "backfilling",
              tombstoned,
              denyUntil: null,
            },
            effects,
          };
        }
        effects.push({ type: "STAMP_CURSOR", position: 0 });
        return {
          next: {
            ...entry,
            state: "live",
            cursor: 0,
            appliedPosition: 0,
            tombstoned,
            denyUntil: null,
          },
          effects,
        };
      }
      if (entry.cursor < event.headPosition) {
        effects.push({ type: "FETCH_RANGE", from: entry.cursor });
        if (
          entry.state === "backfilling" &&
          !entry.tombstoned &&
          entry.denyUntil === null
        ) {
          return { next: entry, effects };
        }
        return {
          next: {
            ...entry,
            state: "backfilling",
            tombstoned,
            denyUntil: null,
          },
          effects,
        };
      }
      if (
        entry.state === "live" &&
        !entry.tombstoned &&
        entry.denyUntil === null
      ) {
        return { next: entry, effects: [] };
      }
      return {
        next: {
          ...entry,
          state: "live",
          tombstoned,
          denyUntil: null,
        },
        effects,
      };
    }

    case "RANGE_APPLIED": {
      if (!event.authorized) {
        if (!isActiveScopeState(entry.state)) {
          return { next: entry, effects: [] };
        }
        return revokeTransition(event.now ?? 0, event.denyTtlMs ?? 300_000);
      }
      if (entry.state !== "backfilling") {
        return { next: entry, effects: [] };
      }
      const nextApplied = Math.max(
        entry.appliedPosition,
        event.appliedPosition,
      );
      const nextCursor = nextApplied;
      const caughtUp = nextCursor >= event.headPosition;
      return {
        next: {
          ...entry,
          state: caughtUp ? "live" : "backfilling",
          cursor: nextCursor,
          appliedPosition: nextApplied,
        },
        effects: [{ type: "STAMP_CURSOR", position: nextCursor }],
      };
    }

    case "RANGE_REFUSED": {
      if (!isActiveScopeState(entry.state)) {
        return { next: entry, effects: [] };
      }
      return revokeTransition(event.now, event.denyTtlMs);
    }

    case "SCOPE_MISSING_IN_SWEEP": {
      if (!shouldSweepChunk(event.authState)) {
        return { next: entry, effects: [] };
      }
      if (!isActiveScopeState(entry.state)) {
        return { next: entry, effects: [] };
      }
      return revokeTransition(event.now, event.denyTtlMs);
    }

    case "EVICT_LOCAL": {
      if (!isActiveScopeState(entry.state)) {
        return { next: entry, effects: [] };
      }
      return {
        next: {
          state: "evicted",
          cursor: null,
          appliedPosition: 0,
          tombstoned: false,
          denyUntil: null,
        },
        effects: [{ type: "EVICT_SCOPE_AND_DETAILS" }],
      };
    }

    case "LATE_COMMIT": {
      if (entry.tombstoned || entry.state === "revoked") {
        return {
          next: entry,
          effects: [{ type: "VETO_COMMIT" }],
        };
      }
      return { next: entry, effects: [] };
    }
  }
}

export function scopeMachineMetaKey(scope: string): string {
  return `synclog:v1:${scope}`;
}

export type ScopeEffectContext = {
  now?: number;
  heldScopes?: ReadonlySet<string>;
  protectedOutboxRows?: ReadonlySet<string>;
  viewerId?: string | null;
  skipRowEvict?: boolean;
  skipDeniedPlant?: boolean;
  skipRevocationPublish?: boolean;
  denyDigest?: string;
  rawViewSet?: ReadonlySet<string>;
  purgedOut?: PurgeTarget[];
  redistributeChunks?: (
    prevChunks: string[][],
    activeScopes: readonly string[],
  ) => string[][];
};

const MACHINE_DENY_MAX = 256;
const MACHINE_DENY_TTL_MS = 5 * 60 * 1000;

function capOrder(a: [string, number], b: [string, number]): number {
  const dirA = a[0].startsWith("dir:") ? 0 : 1;
  const dirB = b[0].startsWith("dir:") ? 0 : 1;
  return dirA - dirB || b[1] - a[1];
}

function clearScopeMetaInDraft(draft: any, scope: string): void {
  const metaKey = scopeMachineMetaKey(scope);
  if (draft.syncMeta && metaKey in draft.syncMeta) {
    const nextMeta = { ...draft.syncMeta };
    delete nextMeta[metaKey];
    draft.syncMeta = nextMeta;
  }
  if (draft.syncLogScopeStamps && scope in draft.syncLogScopeStamps) {
    const nextStamps = { ...draft.syncLogScopeStamps };
    delete nextStamps[scope];
    draft.syncLogScopeStamps = nextStamps;
  }
}

function defaultRedistributeChunks(
  prevChunks: readonly (readonly string[])[] | undefined,
  activeScopes: readonly string[],
): string[][] {
  const activeSet = new Set(activeScopes);
  const next: string[][] = [[], [], [], []];
  const placed = new Set<string>();
  for (let i = 0; i < 4; i++) {
    for (const s of prevChunks?.[i] ?? []) {
      if (activeSet.has(s) && !placed.has(s) && next[i].length < 16) {
        next[i].push(s);
        placed.add(s);
      }
    }
  }
  for (const s of activeScopes) {
    if (placed.has(s)) continue;
    let slot = 0;
    for (let i = 1; i < 4; i++) {
      if (next[i].length < next[slot].length) slot = i;
    }
    if (next[slot].length < 16) {
      next[slot].push(s);
      placed.add(s);
    }
  }
  return next;
}

function pruneAndCapDenied(
  map: Record<string, { digest: string; at: number; waitLeaveView?: boolean }>,
  now: number,
): {
  kept: Record<string, { digest: string; at: number; waitLeaveView?: boolean }>;
  evicted: Set<string>;
} {
  const live = Object.entries(map).filter(
    ([, entry]) => now - entry.at < MACHINE_DENY_TTL_MS,
  );
  live.sort((a, b) => capOrder([a[0], a[1].at], [b[0], b[1].at]));
  return {
    kept: Object.fromEntries(live.slice(0, MACHINE_DENY_MAX)),
    evicted: new Set(live.slice(MACHINE_DENY_MAX).map(([s]) => s)),
  };
}

function capRevocationsMap(
  map: Record<string, number>,
): Record<string, number> {
  const entries = Object.entries(map);
  entries.sort(capOrder);
  return Object.fromEntries(entries.slice(0, MACHINE_DENY_MAX));
}

function removeScopeFromActiveSubs(
  draft: any,
  scope: string,
  now: number,
  ctx?: ScopeEffectContext,
): void {
  const prev = draft.scopeSubscriptions;
  if (!prev || typeof prev !== "object") return;
  const inActive = prev.active && scope in prev.active;
  const inGrace = prev.graceDeadlines && scope in prev.graceDeadlines;
  const inView =
    Array.isArray(prev.viewScopes) && prev.viewScopes.includes(scope);
  if (!inActive && !inGrace && !inView) return;
  const nextActive = { ...(prev.active ?? {}) };
  delete nextActive[scope];
  const nextGrace = { ...(prev.graceDeadlines ?? {}) };
  delete nextGrace[scope];
  const nextViewScopes = Array.isArray(prev.viewScopes)
    ? prev.viewScopes.filter((s: string) => s !== scope)
    : [];
  const nextChunks = ctx?.redistributeChunks
    ? ctx.redistributeChunks(
        prev.chunks ?? [[], [], [], []],
        Object.keys(nextActive),
      )
    : defaultRedistributeChunks(prev.chunks, Object.keys(nextActive));
  draft.scopeSubscriptions = {
    ...prev,
    active: nextActive,
    chunks: nextChunks,
    viewScopes: nextViewScopes,
    graceDeadlines: nextGrace,
    lastReconciledAt: now,
  };
}

function plantTombstoneInDraft(
  draft: any,
  scope: string,
  now: number,
  ctx?: ScopeEffectContext,
): { keptScope: boolean; evicted: Set<string> } {
  const prev = draft.scopeSubscriptions;
  if (!prev || typeof prev !== "object") {
    return { keptScope: true, evicted: new Set() };
  }
  const prevDenied = prev.denied ?? {};
  const live = pruneAndCapDenied(prevDenied, now).kept;
  const at = Math.max(
    now,
    (prevDenied[scope]?.at ?? 0) + 1,
    (draft.scopeRevocations?.[scope] ?? 0) + 1,
  );
  const rawViewSet = ctx?.rawViewSet ?? new Set(extractViewScopes(draft));
  const digest =
    ctx?.denyDigest ?? JSON.stringify(extractScopeCandidates(draft, now));
  const nextDenied = {
    ...live,
    [scope]: rawViewSet.has(scope)
      ? { digest, at, waitLeaveView: true }
      : { digest, at },
  };
  const capped = pruneAndCapDenied(nextDenied, now);
  draft.scopeSubscriptions = {
    ...prev,
    denied: capped.kept,
    lastReconciledAt: now,
  };
  return { keptScope: scope in capped.kept, evicted: capped.evicted };
}

function publishRevocationInDraft(
  draft: any,
  evicted: ReadonlySet<string>,
): void {
  const prev: Record<string, number> = draft.scopeRevocations ?? {};
  const denied: Record<string, { at: number }> =
    draft.scopeSubscriptions?.denied ?? {};
  const nextRaw: Record<string, number> = {};
  for (const [scope, entry] of Object.entries(denied)) {
    if (!scope.startsWith("user:")) nextRaw[scope] = entry.at;
  }
  const next = capRevocationsMap(nextRaw);
  const nextKeys = Object.keys(next);
  const same =
    Object.keys(prev).length === nextKeys.length &&
    nextKeys.every((k) => prev[k] === next[k]);
  if (same) return;
  if (draft.pending) {
    const left = new Set(
      Object.keys(prev).filter((s) => !(s in next) && !evicted.has(s)),
    );
    if (left.size > 0) {
      for (const key of Object.keys(draft.pending)) {
        const entry = draft.pending[key];
        if (entry?.type === "exclude" && left.has(entry.scope)) {
          delete draft.pending[key];
        }
      }
    }
  }
  draft.scopeRevocations = next;
}

export function readMachineEntry(draft: any, scope: string): ScopeMachineEntry {
  const existing: ScopeMachineEntry | undefined = draft.scopeMachine?.[scope];
  const metaCursor = draft.syncMeta?.[scopeMachineMetaKey(scope)]?.cursor;
  const cursorVal = typeof metaCursor === "number" ? metaCursor : null;
  if (existing) {
    if (existing.cursor !== cursorVal) {
      return {
        ...existing,
        cursor: cursorVal,
        appliedPosition: cursorVal ?? 0,
      };
    }
    return existing;
  }
  if (cursorVal !== null) {
    return {
      state: "live",
      cursor: cursorVal,
      appliedPosition: cursorVal,
      tombstoned: false,
      denyUntil: null,
    };
  }
  if (
    draft.scopeSubscriptions?.active &&
    scope in draft.scopeSubscriptions.active
  ) {
    return {
      state: "subscribing",
      cursor: null,
      appliedPosition: 0,
      tombstoned: false,
      denyUntil: null,
    };
  }
  return INITIAL_SCOPE_ENTRY;
}

export function applyScopeMachineEventInDraft(
  draft: any,
  scope: string,
  event: ScopeTransitionEvent,
  ctx?: ScopeEffectContext,
): ScopeTransitionResult {
  const prev = readMachineEntry(draft, scope);
  const result = transitionScopeState(prev, event);
  if (result.next !== prev || draft.scopeMachine?.[scope] !== result.next) {
    draft.scopeMachine = {
      ...(draft.scopeMachine ?? {}),
      [scope]: result.next,
    };
  }
  const eventNow =
    ctx?.now ??
    ("now" in event && typeof event.now === "number" ? event.now : Date.now());
  const userId =
    ctx?.viewerId ??
    (draft.currentUser?._id
      ? String(draft.currentUser._id)
      : (draft.scopeSubscriptions?.principalId ?? null));
  const userScope = userId ? `user:${userId}` : null;

  const hasPlantTombstone = result.effects.some(
    (e) => e.type === "PLANT_TOMBSTONE",
  );
  let keptDenied = true;
  let evictedDenials: Set<string> = new Set();
  if (hasPlantTombstone && !ctx?.skipDeniedPlant) {
    const planted = plantTombstoneInDraft(draft, scope, eventNow, ctx);
    keptDenied = planted.keptScope;
    evictedDenials = planted.evicted;
    if (!keptDenied) {
      draft.scopeMachine = {
        ...(draft.scopeMachine ?? {}),
        [scope]: prev,
      };
    }
  }

  for (const effect of result.effects) {
    switch (effect.type) {
      case "SUBSCRIBE_HEADS": {
        break;
      }
      case "STAMP_CURSOR": {
        const metaKey = scopeMachineMetaKey(scope);
        const current = draft.syncMeta?.[metaKey];
        if (!current || current.cursor !== effect.position) {
          draft.syncMeta = {
            ...(draft.syncMeta ?? {}),
            [metaKey]: {
              ...(current ?? {}),
              cursor: effect.position,
              updatedAt: eventNow,
            },
          };
        }
        break;
      }
      case "DELETE_LEGACY_TEAM_CURSOR": {
        if (draft.syncMeta && effect.legacyKey in draft.syncMeta) {
          const nextMeta = { ...draft.syncMeta };
          delete nextMeta[effect.legacyKey];
          draft.syncMeta = nextMeta;
        }
        break;
      }
      case "EVICT_SCOPE_AND_DETAILS": {
        clearScopeMetaInDraft(draft, scope);
        if (!ctx?.skipRowEvict && ctx?.heldScopes) {
          const targets = purgeUnheldScopeRowsInDraft(draft, ctx.heldScopes, {
            pending: draft.pending,
            protectedOutboxRows: ctx.protectedOutboxRows,
            viewerId: userId,
          });
          ctx.purgedOut?.push(...targets);
        }
        break;
      }
      case "PURGE_SCOPE_AND_DETAILS": {
        clearScopeMetaInDraft(draft, scope);
        removeScopeFromActiveSubs(draft, scope, eventNow, ctx);
        if (keptDenied) {
          const targets = revokeScopeRowsInDraft(
            draft,
            new Set([scope]),
            eventNow,
            userScope,
          );
          ctx?.purgedOut?.push(...targets);
        }
        break;
      }
      case "PLANT_TOMBSTONE": {
        break;
      }
      case "REPLICATE_REVOCATION": {
        if (!ctx?.skipRevocationPublish) {
          publishRevocationInDraft(draft, evictedDenials);
        }
        break;
      }
      case "CLEAR_TOMBSTONE": {
        if (draft.pending) {
          for (const key of Object.keys(draft.pending)) {
            const entry = draft.pending[key];
            if (entry?.type === "exclude" && entry.scope === scope) {
              delete draft.pending[key];
            }
          }
        }
        if (
          draft.scopeSubscriptions?.denied &&
          scope in draft.scopeSubscriptions.denied
        ) {
          const nextDenied = { ...draft.scopeSubscriptions.denied };
          delete nextDenied[scope];
          draft.scopeSubscriptions = {
            ...draft.scopeSubscriptions,
            denied: nextDenied,
          };
        }
        if (draft.scopeRevocations && scope in draft.scopeRevocations) {
          const nextRev = { ...draft.scopeRevocations };
          delete nextRev[scope];
          draft.scopeRevocations = nextRev;
        }
        break;
      }
      case "FETCH_RANGE":
      case "VETO_COMMIT": {
        break;
      }
    }
  }
  return result;
}
