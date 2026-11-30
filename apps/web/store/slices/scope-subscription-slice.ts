import { forgetUndoRows } from "@platform/engine";
import { withCacheEvictions } from "../cache-eviction";
import {
  computeEvictionsForPurge,
  extractScopeCandidates,
  extractViewScopes,
  isKnownHomeScope,
  purgeUnheldScopeRowsInDraft,
  SCOPE_VIEW_TARGET_OWNERS_MAX,
  isScopeViewTargetKind,
  type PurgeTarget,
  type ScopeViewTarget,
} from "../scope-subscription-candidates";
import {
  SCOPE_DENY_MAX,
  SCOPE_DENY_TTL_MS,
  SCOPE_HEADS_CHUNK_COUNT,
  SCOPE_HEADS_CHUNK_SIZE,
  SCOPE_SUBSCRIPTION_BUDGET,
  candidatesDigest,
  distributeChunks,
  initialScopeSubscriptionState,
  reconcileScopeSubscriptions,
  sameStringArray,
  type ScopeDenyEntry,
  type ScopeSubscriptionState,
} from "../scope-subscriptions";
import {
  INITIAL_SCOPE_ENTRY,
  applyScopeMachineEventInDraft,
  type ScopeMachineEntry,
  type ScopeTransitionEvent,
  type ScopeTransitionResult,
} from "./scope-subscription-machine";

function liftDeniedExcludes(draft: any, scopes: ReadonlySet<string>): void {
  if (scopes.size === 0 || !draft.pending) return;
  for (const key of Object.keys(draft.pending)) {
    const entry = draft.pending[key];
    if (entry?.type === "exclude" && scopes.has(entry.scope)) {
      delete draft.pending[key];
    }
  }
}

function capOrder(a: [string, number], b: [string, number]): number {
  const dirA = a[0].startsWith("dir:") ? 0 : 1;
  const dirB = b[0].startsWith("dir:") ? 0 : 1;
  return dirA - dirB || b[1] - a[1];
}

function capRevocations(
  entries: Array<[string, number]>,
): Record<string, number> {
  entries.sort(capOrder);
  return Object.fromEntries(entries.slice(0, SCOPE_DENY_MAX));
}

function revocationsOf(
  denied: Record<string, ScopeDenyEntry> | undefined,
): Record<string, number> {
  const entries: Array<[string, number]> = [];
  for (const [scope, entry] of Object.entries(denied ?? {})) {
    if (isKnownHomeScope(scope) && !scope.startsWith("user:"))
      entries.push([scope, entry.at]);
  }
  return capRevocations(entries);
}

function sameRevocations(
  a: Record<string, number> | undefined,
  b: Record<string, number>,
): boolean {
  const keys = Object.keys(b);
  if (!a || Object.keys(a).length !== keys.length) return false;
  return keys.every((k) => a[k] === b[k]);
}

function publishScopeRevocationsInDraft(
  draft: any,
  evicted: ReadonlySet<string> = new Set(),
): void {
  const prev: Record<string, number> = draft.scopeRevocations ?? {};
  const next = revocationsOf(draft.scopeSubscriptions?.denied);
  if (sameRevocations(prev, next)) return;
  const left = new Set(
    Object.keys(prev).filter(
      (scope) => !(scope in next) && !evicted.has(scope),
    ),
  );
  liftDeniedExcludes(draft, left);
  draft.scopeRevocations = next;
}

function revocationsCurrent(state: any): boolean {
  return sameRevocations(
    state.scopeRevocations ?? {},
    revocationsOf(state.scopeSubscriptions?.denied),
  );
}

function liveDenied(
  denied: Record<string, ScopeDenyEntry> | undefined,
  now: number,
): { kept: Record<string, ScopeDenyEntry>; evicted: Set<string> } {
  const live = Object.entries(denied ?? {}).filter(
    ([, entry]) => now - entry.at < SCOPE_DENY_TTL_MS,
  );
  live.sort((a, b) => capOrder([a[0], a[1].at], [b[0], b[1].at]));
  return {
    kept: Object.fromEntries(live.slice(0, SCOPE_DENY_MAX)),
    evicted: new Set(live.slice(SCOPE_DENY_MAX).map(([scope]) => scope)),
  };
}

export function reconcileScopeSubscriptionsInDraft(
  draft: any,
  now: number,
  activePaths?: string[],
  protectedOutboxRows?: ReadonlySet<string>,
): {
  addedScopes: string[];
  removedScopes: string[];
  evictedScopes: string[];
  expiredGraceScopes: string[];
  nextGraceExpiryAt: number | null;
  purged: PurgeTarget[];
} {
  const candidates = extractScopeCandidates(draft, now, { activePaths });
  const prev = draft.scopeSubscriptions ?? initialScopeSubscriptionState();
  const result = reconcileScopeSubscriptions(prev, candidates, now);
  if (result.state !== prev) {
    draft.scopeSubscriptions = result.state;
  }
  const clearedDenied = new Set<string>();
  for (const scope of Object.keys(prev.denied ?? {})) {
    if (!(scope in result.state.denied)) clearedDenied.add(scope);
  }
  for (const scope of clearedDenied) {
    applyScopeMachineEventInDraft(draft, scope, { type: "CLEAR_DENIAL" });
  }
  if (!candidates.principalId) {
    for (const scope of Object.keys(draft.scopeMachine ?? {})) {
      applyScopeMachineEventInDraft(draft, scope, { type: "SIGN_OUT" });
    }
  }
  for (const scope of result.addedScopes) {
    applyScopeMachineEventInDraft(draft, scope, {
      type: "SUBSCRIBE",
      now,
      accessRestored: clearedDenied.has(scope),
    });
  }

  let purged: PurgeTarget[] = [];
  if (result.removedScopes.length > 0 && candidates.principalId) {
    const outboxRows =
      protectedOutboxRows ??
      (typeof draft._protectedOutboxRows === "function"
        ? draft._protectedOutboxRows()
        : undefined);
    const heldSet = new Set(result.activeScopes);
    let didEvictRows = false;
    for (const scope of result.removedScopes) {
      const res = applyScopeMachineEventInDraft(
        draft,
        scope,
        { type: "EVICT_LOCAL" },
        {
          now,
          heldScopes: heldSet,
          protectedOutboxRows: outboxRows,
          viewerId: candidates.principalId,
          skipRowEvict: didEvictRows,
          purgedOut: purged,
        },
      );
      if (res.effects.some((e) => e.type === "EVICT_SCOPE_AND_DETAILS")) {
        didEvictRows = true;
      }
    }
    if (!didEvictRows) {
      purged = purgeUnheldScopeRowsInDraft(draft, heldSet, {
        pending: draft.pending,
        protectedOutboxRows: outboxRows,
        viewerId: candidates.principalId,
      });
    }
  }
  publishScopeRevocationsInDraft(draft);
  return {
    addedScopes: result.addedScopes,
    removedScopes: result.removedScopes,
    evictedScopes: result.evictedScopes,
    expiredGraceScopes: result.expiredGraceScopes,
    nextGraceExpiryAt: result.nextGraceExpiryAt,
    purged,
  };
}

function denyScopesInDraft(
  draft: any,
  scopes: readonly string[],
  now: number,
): PurgeTarget[] {
  if (scopes.length === 0) return [];
  const prev: ScopeSubscriptionState =
    draft.scopeSubscriptions ?? initialScopeSubscriptionState();
  const userId = draft.currentUser?._id
    ? String(draft.currentUser._id)
    : prev.principalId;
  const userScope = userId ? `user:${userId}` : null;
  const toDeny = scopes.filter((s) => s && s !== userScope);
  if (toDeny.length === 0) return [];

  const candidates = extractScopeCandidates(draft, now);
  const digest = candidatesDigest(candidates);
  const rawViewSet = new Set(extractViewScopes(draft));
  const purged: PurgeTarget[] = [];
  const redistributeChunks = (
    prevChunks: string[][],
    activeScopes: readonly string[],
  ) =>
    distributeChunks(
      prevChunks,
      activeScopes,
      SCOPE_HEADS_CHUNK_SIZE,
      SCOPE_HEADS_CHUNK_COUNT,
    );

  for (const scope of toDeny) {
    applyScopeMachineEventInDraft(draft, scope, {
      type: "SUBSCRIBE",
      now,
      accessRestored: true,
    });
    applyScopeMachineEventInDraft(
      draft,
      scope,
      {
        type: "RANGE_REFUSED",
        now,
        denyTtlMs: SCOPE_DENY_TTL_MS,
      },
      {
        now,
        viewerId: userId,
        denyDigest: digest,
        rawViewSet,
        purgedOut: purged,
        redistributeChunks,
      },
    );
  }
  return purged;
}

function cleanViewTargets(
  targets: readonly ScopeViewTarget[],
): ScopeViewTarget[] {
  const seen = new Set<string>();
  const out: ScopeViewTarget[] = [];
  for (const target of targets) {
    if (!target || !isScopeViewTargetKind(target.kind)) continue;
    if (typeof target.id !== "string" || target.id.length === 0) continue;
    const key = `${target.kind}:${target.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind: target.kind, id: target.id });
  }
  return out;
}

function sameViewTargets(
  a: readonly ScopeViewTarget[] | undefined,
  b: readonly ScopeViewTarget[],
): boolean {
  if (!a || a.length !== b.length) return false;
  return a.every((t, i) => t.kind === b[i].kind && t.id === b[i].id);
}

const DETAIL_STORE_OF: Record<string, string> = {
  docs: "docDetails",
  tasks: "taskComments",
};

function forgetRevokedUndo(targets: readonly PurgeTarget[]): void {
  if (targets.length === 0) return;
  const rows = new Set<string>();
  for (const { collection, id } of targets) {
    rows.add(`${collection}:${id}`);
    const detail = DETAIL_STORE_OF[collection];
    if (detail) rows.add(`${detail}:${id}`);
  }
  forgetUndoRows(rows);
}

function commitDeny(
  state: any,
  scopes: readonly string[],
  now: number,
): PurgeTarget[] {
  const targets: PurgeTarget[] = state._commitScopeDeny(scopes, now);
  forgetRevokedUndo(targets);
  return targets;
}

export type ScopeSubscriptionSlice = {
  scopeSubscriptions: ScopeSubscriptionState;
  scopeMachine: Record<string, ScopeMachineEntry>;
  _commitScopeTransition: (
    scope: string,
    event: ScopeTransitionEvent,
  ) => { result: ScopeTransitionResult; purged: PurgeTarget[] };
  transitionScope: (
    scope: string,
    event: ScopeTransitionEvent,
  ) => ScopeTransitionResult;
  scopeViewTargets: Record<string, ScopeViewTarget[]>;
  setScopeViewTargets: (
    owner: string,
    targets: readonly ScopeViewTarget[],
  ) => void;
  reconcileScopeSubscriptions: (
    now?: number,
    activePaths?: string[],
  ) => ReturnType<typeof reconcileScopeSubscriptionsInDraft>;
  purgeUnheldScopeRows: (
    heldScopes?: ReadonlySet<string> | readonly string[],
  ) => PurgeTarget[];
  denyScopeSubscriptions: (
    scopes: readonly string[],
    now?: number,
  ) => PurgeTarget[];
  clearDeniedScopeSubscriptions: (scopes?: readonly string[]) => void;
  revokeTeamScope: (teamId: string, now?: number) => PurgeTarget[];
  purgeTeamScopeRows: (teamId: string) => void;
  liftScopeExcludes: (scopeKey: string) => void;
  scopeRevocations: Record<string, number>;
  applyReplicatedScopeRevocations: (value: unknown) => void;
  adoptScopeRevocations: (now?: number) => void;
  _commitReplicatedScopeRevocations: (value: unknown) => {
    entered: string[];
    targets: PurgeTarget[];
  };
  setPeerViewScopes: (peerId: string, scopes: readonly string[]) => void;
  clearPeerViewScopes: () => void;
  _commitScopeReconcile: (
    now: number,
    activePaths?: string[],
    protectedOutboxRows?: ReadonlySet<string>,
  ) => ReturnType<typeof reconcileScopeSubscriptionsInDraft>;
  _commitScopeEvict: (
    heldScopes: ReadonlySet<string>,
    protectedOutboxRows?: ReadonlySet<string>,
  ) => PurgeTarget[];
  _commitScopeDeny: (scopes: readonly string[], now: number) => PurgeTarget[];
};

export function createScopeSubscriptionSlice(
  syncFn: <F extends (...args: any[]) => any>(fn: F) => F,
  getState?: () => any,
): ScopeSubscriptionSlice {
  const readState = (self: any) => (getState ? getState() : self);

  return {
    scopeSubscriptions: initialScopeSubscriptionState(),
    scopeMachine: {},
    _commitScopeTransition: syncFn(function (
      this: any,
      scope: string,
      event: ScopeTransitionEvent,
    ): { result: ScopeTransitionResult; purged: PurgeTarget[] } {
      const purged: PurgeTarget[] = [];
      const result = applyScopeMachineEventInDraft(this, scope, event, {
        purgedOut: purged,
      });
      return { result, purged };
    }),
    transitionScope(
      this: any,
      scope: string,
      event: ScopeTransitionEvent,
    ): ScopeTransitionResult {
      const state = readState(this);
      const { result, purged } = state._commitScopeTransition(scope, event);
      forgetRevokedUndo(purged);
      return result;
    },
    scopeViewTargets: {},
    scopeRevocations: {},

    setScopeViewTargets: syncFn(function (
      this: any,
      owner: string,
      targets: readonly ScopeViewTarget[],
    ) {
      if (!owner) return;
      const prev: Record<string, ScopeViewTarget[]> =
        this.scopeViewTargets ?? {};
      const clean = cleanViewTargets(targets);
      if (clean.length === 0) {
        if (!(owner in prev)) return;
        const next = { ...prev };
        delete next[owner];
        this.scopeViewTargets = next;
        return;
      }
      const owners = Object.keys(prev);
      if (
        sameViewTargets(prev[owner], clean) &&
        owners[owners.length - 1] === owner
      )
        return;
      const next: Record<string, ScopeViewTarget[]> = {};
      const others = Object.keys(prev).filter((k) => k !== owner);
      const keep = others.slice(
        Math.max(0, others.length - (SCOPE_VIEW_TARGET_OWNERS_MAX - 1)),
      );
      for (const k of keep) next[k] = prev[k];
      next[owner] = clean;
      this.scopeViewTargets = next;
    }),

    _commitScopeReconcile: syncFn(function (
      this: any,
      now: number,
      activePaths?: string[],
      protectedOutboxRows?: ReadonlySet<string>,
    ) {
      return reconcileScopeSubscriptionsInDraft(
        this,
        now,
        activePaths,
        protectedOutboxRows,
      );
    }),

    _commitScopeEvict: syncFn(function (
      this: any,
      heldScopes: ReadonlySet<string>,
      protectedOutboxRows?: ReadonlySet<string>,
    ) {
      const viewerId = this.currentUser?._id
        ? String(this.currentUser._id)
        : null;
      const purged: PurgeTarget[] = [];
      const toEvict = new Set<string>();
      for (const scope of Object.keys(this.scopeMachine ?? {})) {
        if (!heldScopes.has(scope) && !scope.startsWith("user:"))
          toEvict.add(scope);
      }
      for (const key of Object.keys(this.syncMeta ?? {})) {
        if (!key.startsWith("synclog:v1:")) continue;
        const scope = key.slice("synclog:v1:".length);
        if (!heldScopes.has(scope) && !scope.startsWith("user:"))
          toEvict.add(scope);
      }
      let didEvictRows = false;
      for (const scope of toEvict) {
        const res = applyScopeMachineEventInDraft(
          this,
          scope,
          { type: "EVICT_LOCAL" },
          {
            heldScopes,
            protectedOutboxRows,
            viewerId,
            skipRowEvict: didEvictRows,
            purgedOut: purged,
          },
        );
        if (res.effects.some((e) => e.type === "EVICT_SCOPE_AND_DETAILS")) {
          didEvictRows = true;
        }
      }
      if (!didEvictRows) {
        purged.push(
          ...purgeUnheldScopeRowsInDraft(this, heldScopes, {
            pending: this.pending,
            protectedOutboxRows,
            viewerId,
          }),
        );
      }
      return purged;
    }),

    _commitScopeDeny: syncFn(function (
      this: any,
      scopes: readonly string[],
      now: number,
    ) {
      return denyScopesInDraft(this, scopes, now);
    }),

    reconcileScopeSubscriptions(
      this: any,
      now = Date.now(),
      activePaths?: string[],
    ) {
      const state = readState(this);
      const outboxRows = state._protectedOutboxRows?.();
      const candidates = extractScopeCandidates(state, now, { activePaths });
      const prev: ScopeSubscriptionState =
        state.scopeSubscriptions ?? initialScopeSubscriptionState();
      const preview = reconcileScopeSubscriptions(prev, candidates, now);
      if (
        preview.state === prev &&
        preview.removedScopes.length === 0 &&
        revocationsCurrent(state)
      ) {
        return {
          addedScopes: [],
          removedScopes: [],
          evictedScopes: [],
          expiredGraceScopes: [],
          nextGraceExpiryAt: preview.nextGraceExpiryAt,
          purged: [],
        };
      }
      const { evictions } =
        preview.removedScopes.length > 0 && candidates.principalId
          ? computeEvictionsForPurge(state, new Set(preview.activeScopes), {
              pending: state.pending,
              protectedOutboxRows: outboxRows,
              viewerId: candidates.principalId,
            })
          : { evictions: [] };
      let out!: ReturnType<typeof reconcileScopeSubscriptionsInDraft>;
      if (evictions.length > 0) {
        withCacheEvictions(evictions, () => {
          out = state._commitScopeReconcile(now, activePaths, outboxRows);
        });
      } else {
        out = state._commitScopeReconcile(now, activePaths, outboxRows);
      }
      return out;
    },

    purgeUnheldScopeRows(
      this: any,
      heldScopes?: ReadonlySet<string> | readonly string[],
    ) {
      const state = readState(this);
      if (!state.scopeSubscriptions) return [];
      const outboxRows = state._protectedOutboxRows?.();
      const set =
        heldScopes instanceof Set
          ? heldScopes
          : new Set(heldScopes ?? Object.keys(state.scopeSubscriptions.active));
      const { evictions } = computeEvictionsForPurge(state, set, {
        pending: state.pending,
        protectedOutboxRows: outboxRows,
        viewerId: state.currentUser?._id ? String(state.currentUser._id) : null,
      });
      if (evictions.length === 0) return [];
      let out: PurgeTarget[] = [];
      withCacheEvictions(evictions, () => {
        out = state._commitScopeEvict(set, outboxRows);
      });
      return out;
    },

    denyScopeSubscriptions(
      this: any,
      scopes: readonly string[],
      now = Date.now(),
    ) {
      if (scopes.length === 0) return [];
      const state = readState(this);
      const userId = state.currentUser?._id
        ? String(state.currentUser._id)
        : state.scopeSubscriptions?.principalId;
      const userScope = userId ? `user:${userId}` : null;
      const denySet = new Set(scopes.filter((s) => s && s !== userScope));
      if (denySet.size === 0) return [];
      return commitDeny(state, [...denySet], now);
    },

    revokeTeamScope(this: any, teamId: string, now = Date.now()) {
      if (!teamId) return [];
      const state = readState(this);
      const out = commitDeny(state, [`dir:${teamId}`], now);
      state.dropTeamFeedCache(teamId);
      return out;
    },

    _commitReplicatedScopeRevocations: syncFn(function (
      this: any,
      value: unknown,
    ): { entered: string[]; targets: PurgeTarget[] } {
      const prev: Record<string, number> = this.scopeRevocations ?? {};
      const incoming: Array<[string, number]> = [];
      if (value && typeof value === "object") {
        for (const [scope, at] of Object.entries(value)) {
          if (
            isKnownHomeScope(scope) &&
            !scope.startsWith("user:") &&
            typeof at === "number" &&
            Number.isFinite(at)
          )
            incoming.push([scope, Math.max(at, prev[scope] ?? at)]);
        }
      }
      const offered = new Set(incoming.map(([scope]) => scope));
      const next = capRevocations(incoming);
      const entered = new Set<string>();
      for (const [scope, at] of Object.entries(next))
        if (prev[scope] === undefined || at > prev[scope]) entered.add(scope);
      const left = new Set<string>();
      for (const scope of Object.keys(prev))
        if (!offered.has(scope)) left.add(scope);
      for (const scope of left) {
        applyScopeMachineEventInDraft(this, scope, { type: "CLEAR_DENIAL" });
      }
      const targets: PurgeTarget[] = [];
      if (entered.size > 0) {
        const now = Date.now();
        for (const scope of entered) {
          applyScopeMachineEventInDraft(this, scope, {
            type: "SUBSCRIBE",
            now,
            accessRestored: true,
          });
          applyScopeMachineEventInDraft(
            this,
            scope,
            {
              type: "RANGE_REFUSED",
              now,
              denyTtlMs: SCOPE_DENY_TTL_MS,
            },
            {
              now,
              purgedOut: targets,
              skipDeniedPlant: true,
              skipRevocationPublish: true,
            },
          );
        }
      }
      if (!sameRevocations(prev, next)) this.scopeRevocations = next;
      return { entered: [...entered], targets };
    }),

    applyReplicatedScopeRevocations(this: any, value: unknown) {
      const state = readState(this);
      const { entered, targets } =
        state._commitReplicatedScopeRevocations(value);
      forgetRevokedUndo(targets);
      for (const scope of entered) {
        const teamId = scope.startsWith("dir:") ? scope.slice(4) : null;
        if (teamId) state.dropTeamFeedCache(teamId);
      }
    },

    adoptScopeRevocations(this: any, now = Date.now()) {
      const state = readState(this);
      const denied = state.scopeSubscriptions?.denied ?? {};
      const scopes = Object.keys(state.scopeRevocations ?? {}).filter(
        (scope) => !(scope in denied),
      );
      if (scopes.length > 0) commitDeny(state, scopes, now);
    },

    clearDeniedScopeSubscriptions: syncFn(function (
      this: any,
      scopes?: readonly string[],
    ) {
      const denied = this.scopeSubscriptions?.denied ?? {};
      const requested = new Set(
        (scopes ?? Object.keys(denied)).filter((s) => isKnownHomeScope(s)),
      );
      for (const scope of requested) {
        applyScopeMachineEventInDraft(this, scope, { type: "CLEAR_DENIAL" });
      }
      publishScopeRevocationsInDraft(this);
    }),

    setPeerViewScopes: syncFn(function (
      this: any,
      peerId: string,
      scopes: readonly string[],
    ) {
      if (!peerId) return;
      const prev = this.scopeSubscriptions ?? initialScopeSubscriptionState();
      const clean = [
        ...new Set(
          scopes.filter(
            (s): s is string => typeof s === "string" && isKnownHomeScope(s),
          ),
        ),
      ]
        .sort()
        .slice(0, SCOPE_SUBSCRIPTION_BUDGET);
      const prevScopes = prev.peerViews?.[peerId] ?? [];
      if (sameStringArray(prevScopes, clean)) return;
      const nextPeerViews = { ...(prev.peerViews ?? {}) };
      if (clean.length === 0) {
        delete nextPeerViews[peerId];
      } else {
        nextPeerViews[peerId] = clean;
      }
      this.scopeSubscriptions = {
        ...prev,
        peerViews: nextPeerViews,
      };
    }),

    clearPeerViewScopes: syncFn(function (this: any) {
      const prev = this.scopeSubscriptions;
      if (!prev?.peerViews || Object.keys(prev.peerViews).length === 0) return;
      this.scopeSubscriptions = {
        ...prev,
        peerViews: {},
      };
    }),

    purgeTeamScopeRows: syncFn(function (this: any, teamId: string) {
      const dirScope = `dir:${teamId}`;
      const now = Date.now();
      applyScopeMachineEventInDraft(this, dirScope, {
        type: "SUBSCRIBE",
        now,
        accessRestored: true,
      });
      applyScopeMachineEventInDraft(
        this,
        dirScope,
        {
          type: "RANGE_REFUSED",
          now,
          denyTtlMs: SCOPE_DENY_TTL_MS,
        },
        { now },
      );
      if (typeof this.dropTeamFeedCache === "function") {
        this.dropTeamFeedCache(teamId);
      }
    }),

    liftScopeExcludes: syncFn(function (this: any, scopeKey: string) {
      for (const [key, entry] of Object.entries(this.pending ?? {})) {
        if (
          (entry as any)?.type === "exclude" &&
          (entry as any).scope === scopeKey
        ) {
          delete this.pending[key];
        }
      }
    }),
  };
}
