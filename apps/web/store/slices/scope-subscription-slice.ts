import {
  extractScopeCandidates,
  isKnownHomeScope,
  SCOPE_VIEW_TARGET_OWNERS_MAX,
  isScopeViewTargetKind,
  type ScopeStoreInput,
  type ScopeViewTarget,
} from "../scope-subscription-candidates";
import {
  SCOPE_SUBSCRIPTION_BUDGET,
  initialScopeSubscriptionState,
  reconcileScopeSubscriptions,
  sameStringArray,
  type ScopeSubscriptionState,
} from "../scope-subscriptions";
import type { ScopeEntry } from "../scope-sync-state";

type ScopeSelection = Pick<
  ScopeSubscriptionSlice,
  "scopeSubscriptions" | "scopeViewTargets"
> &
  ScopeStoreInput & { scopeMachine: Record<string, ScopeEntry> };

export function reconcileScopeSubscriptionsInDraft(
  draft: ScopeSelection,
  now: number,
  activePaths?: string[],
) {
  const candidates = extractScopeCandidates(draft, now, { activePaths });
  const denials = Object.fromEntries(
    Object.entries(draft.scopeMachine).flatMap(([scope, entry]) =>
      entry.denyUntil === null ? [] : [[scope, entry.denyUntil]],
    ),
  );
  const result = reconcileScopeSubscriptions(
    draft.scopeSubscriptions,
    candidates,
    now,
    { denials },
  );
  if (result.state !== draft.scopeSubscriptions)
    draft.scopeSubscriptions = result.state;
  return result;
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

export type ScopeSubscriptionSlice = {
  scopeSubscriptions: ScopeSubscriptionState;
  scopeViewTargets: Record<string, ScopeViewTarget[]>;
  setScopeViewTargets(owner: string, targets: readonly ScopeViewTarget[]): void;
  reconcileScopeSubscriptions(
    now?: number,
    activePaths?: string[],
  ): ReturnType<typeof reconcileScopeSubscriptionsInDraft>;
  setPeerViewScopes(peerId: string, scopes: readonly string[]): void;
  clearPeerViewScopes(): void;
};

export function createScopeSubscriptionSlice(
  syncFn: <F extends (...args: any[]) => any>(fn: F) => F,
): ScopeSubscriptionSlice {
  return {
    scopeSubscriptions: initialScopeSubscriptionState(),
    scopeViewTargets: {},
    reconcileScopeSubscriptions: syncFn(function (
      this: ScopeSelection,
      now = Date.now(),
      activePaths?: string[],
    ) {
      return reconcileScopeSubscriptionsInDraft(this, now, activePaths);
    }),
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
  };
}
