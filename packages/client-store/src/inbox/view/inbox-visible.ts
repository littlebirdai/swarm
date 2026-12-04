import type { InboxOverlayDeps } from "../../inbox-overlays";
import type { InboxSession } from "../../inbox-store";
import { resolveShowOld } from "../../slices/client-state-slice";
import {
  type InboxMembership,
  teamInboxIdsOf,
  renderInboxEpoch,
  keepOverlayDeps,
  filterInboxScope,
  computeInboxMembership,
  partitionWorkingSet,
} from "./inbox-membership";
import { PLACED_MEMO_CAP } from "./placement-model";

type InboxVisible = {
  visibleSessions: Record<string, InboxSession>;
  oldCount: number;
  membership: InboxMembership | null;
  scoped: Record<string, InboxSession>;
};

const _visibleMemo = new Map<string, { key: unknown[]; val: InboxVisible }>();

export function computeInboxVisible(
  state: {
    sessions: Record<string, InboxSession>;
    clientState: {
      ui?: {
        inbox_scope?: "mine" | "team";
        inbox_show_old?: boolean;
        active_team_id?: string | null;
      };
    };
    currentUser?: { _id?: unknown } | null;
    teamInboxIds?: ReadonlySet<string>;
    teamInboxIdSnapshot?: { team_id: string | null } | null;
    sessionsProjection?: Record<string, { epoch: number }>;
    pendingSessionCreates?: Record<string, unknown>;
  },
  opts?: {
    focusedId?: string | null;
    scope?: "mine" | "team";
    now?: number;
    deps?: InboxOverlayDeps;
  },
): InboxVisible {
  const scope = opts?.scope ?? state.clientState.ui?.inbox_scope ?? "mine";
  const showOld = resolveShowOld(state.clientState.ui);
  const meId = state.currentUser?._id?.toString?.() ?? null;
  const focusedId = opts?.focusedId ?? null;
  const teamInboxIds = teamInboxIdsOf(state);

  const epoch = renderInboxEpoch(
    state.sessionsProjection,
    opts?.now ?? Date.now(),
  );

  const deps =
    opts?.deps ??
    keepOverlayDeps(state.sessions, focusedId, state.pendingSessionCreates);
  const key = [
    state.sessions,
    scope,
    showOld,
    meId,
    teamInboxIds,
    focusedId,
    epoch,
    [...deps.pendingCreateIds].sort().join(","),
  ];
  const slot = `${scope}\x1f${focusedId ?? ""}`;
  const memo = _visibleMemo.get(slot);
  if (
    memo &&
    key.length === memo.key.length &&
    key.every((v, i) => Object.is(v, memo.key[i]))
  ) {
    return memo.val;
  }
  const scoped = filterInboxScope(
    state.sessions,
    scope,
    meId,
    teamInboxIds,
    focusedId,
  );
  let result: InboxVisible;
  if (scope === "team") {
    result = { visibleSessions: scoped, oldCount: 0, membership: null, scoped };
  } else {
    const membership = computeInboxMembership(scoped, epoch);
    result = {
      ...partitionWorkingSet(scoped, membership, { showOld, deps }),
      membership,
      scoped,
    };
  }
  _visibleMemo.set(slot, { key, val: result });
  if (_visibleMemo.size > PLACED_MEMO_CAP)
    _visibleMemo.delete(_visibleMemo.keys().next().value!);
  return result;
}

type VisibleMemoEntry = { key: unknown[]; val: InboxVisible };

export function resetVisibleMemo(): void {
  _visibleMemo.clear();
}

export function __inboxVisibleWindowSlots() {
  return {
    fresh: () => ({ _visibleMemo: new Map<string, VisibleMemoEntry>() }),
    get: () => ({ _visibleMemo: new Map(_visibleMemo) }),
    set: (s: { _visibleMemo: Map<string, VisibleMemoEntry> }): void => {
      _visibleMemo.clear();
      for (const [slot, entry] of s._visibleMemo) _visibleMemo.set(slot, entry);
    },
  };
}
