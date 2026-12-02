import { isConvexId } from "../../../lib/entityLinks";
import { liveFactsOf } from "../../../lib/liveness";
import {
  isSessionDismissed,
  isSessionStashed,
} from "../../../lib/sessionRetirement";
import {
  collectInboxOverlayDeps,
  overlaysAffecting,
} from "../../inboxOverlays";
import type { InboxSession } from "../../inboxStore";
import { resolveShowOld } from "../../slices/client-state-slice";
import type { SessionDecisionItem } from "../../slices/decisions-slice";
import {
  sessionsWakeSig,
  membershipTimeSig,
  pendingSendWakeSig,
  placementDecisionsSig,
} from "../state/wake-signatures";
import {
  sharedPlacementOf,
  type RowPlacementEntry,
  isMemberCandidate,
} from "../utils/row-adapters";
import {
  isSessionHidden,
  isSpawnedWorker,
  workerNeedsYou,
  sessionWorkState,
  waitsOnViewer,
} from "../utils/session-classify";
import {
  type RankedSession,
  sessionSortRank,
  sessionSortKey,
  compareRankedSessions,
  sessionSortTime,
  compareDeferred,
} from "../utils/session-rank";
import {
  resetMembershipMemo,
  renderInboxEpoch,
  teamInboxIdsOf,
  wearsAny,
  IN_FLIGHT_OVERLAYS,
  type InboxMembership,
} from "./inbox-membership";
import {
  nestsWorkers,
  inboxNestParentOf,
  nestedSessionIds,
} from "./inbox-nesting";
import { computeInboxVisible, resetVisibleMemo } from "./inbox-visible";
import {
  claimParityCheck,
  placedMemoEntry,
  rememberPlaced,
  resetPlacementMemo,
  type PlaceInboxState,
  type PlacedInbox,
  EMPTY_PLACEMENT_OBJ,
  placementDeadlineSig,
  refreshPlacedRows,
  deriveInboxAsking,
  type InboxRowPlacement,
  KILLED_RECENT_MS,
  questionPredicate,
  type InboxSectionKey,
  SECTION_OF_BUCKET,
  samePlacements,
  sameTally,
  reuseArray,
  EMPTY_TRUNCATED,
  reuseArrayMap,
  sameCounts,
  projectReplicaInbox,
} from "./placement-model";
import {
  nestParentIdOf,
  isAgentTeamWorker,
} from "@codecast/convex/convex/ccAccountsShared";
import { isClosedSession } from "@codecast/inbox/closedSession";
import {
  isOrphanOrSubagent,
  rollupParentIdOf,
} from "@codecast/inbox/inboxMembership";
import {
  deriveLiveAt,
  rideLeadPlacements,
  isUnderRole,
  emptyInboxTally,
  type InboxBucket,
  digestProjection,
} from "@codecast/inbox/inboxProjection";

export function __resetInboxPlacementCacheForTests(): void {
  resetPlacementMemo();
  resetMembershipMemo();
  resetVisibleMemo();
}

export function placeInboxRows(
  state: PlaceInboxState,
  opts: {
    focusedId?: string | null;
    scope?: "mine" | "team";
    now?: number;
    nowMono?: number;
  } = {},
): PlacedInbox {
  const now = Math.min(
    opts.now ?? Date.now(),
    state.livenessHeldAt ?? Infinity,
  );
  const scope = opts.scope ?? state.clientState.ui?.inbox_scope ?? "mine";
  const showOld = resolveShowOld(state.clientState.ui);
  const meId = state.currentUser?._id?.toString?.() ?? null;
  const focusedId = opts.focusedId ?? null;
  const epoch = renderInboxEpoch(state.sessionsProjection, now);
  const teamInboxIds = teamInboxIdsOf(state);
  const pendingCreates = state.pendingSessionCreates ?? EMPTY_PLACEMENT_OBJ;
  const decisions =
    state.sessionDecisions ??
    (EMPTY_PLACEMENT_OBJ as Record<string, SessionDecisionItem>);
  const slot = `${scope}\x1f${focusedId ?? ""}`;

  const key = [
    sessionsWakeSig(state.sessions),
    membershipTimeSig(state.sessions),
    placementDeadlineSig(state, now),
    showOld,
    meId,
    teamInboxIds,
    epoch,
    state.sessionsWithQueuedMessages,
    pendingSendWakeSig(state.pendingMessages),
    Object.keys(pendingCreates).sort().join(","),
    placementDecisionsSig(decisions),
    state.questionResolutions,
    state.newSessionHolds,
    state.killedShelf?.ids,
  ];
  const memo = placedMemoEntry(slot);
  const sameKey =
    memo != null &&
    memo.key.length === key.length &&
    key.every((v, i) => Object.is(v, memo.key[i]));

  if (memo && sameKey) {
    if (memo.sessions === state.sessions) return memo.val;
    const refreshed = refreshPlacedRows(memo, state.sessions, now);
    if (refreshed) {
      rememberPlaced(slot, { key, sessions: state.sessions, val: refreshed });
      return refreshed;
    }
  }

  const deps = collectInboxOverlayDeps(
    {
      sessions: state.sessions,
      pending: state.pending ?? {},
      pendingMessages: state.pendingMessages,
      pendingSessionCreates: pendingCreates,
      currentSessionId: focusedId,
      sessionsWithQueuedMessages: state.sessionsWithQueuedMessages,
      blockedReviveRequestedAt: state.blockedReviveRequestedAt ?? {},
    },
    now,
  );
  const inFlight = (id: string) => wearsAny(id, deps, IN_FLIGHT_OVERLAYS);

  const { visibleSessions, oldCount, membership, scoped } = computeInboxVisible(
    state as Parameters<typeof computeInboxVisible>[0],
    { focusedId, scope, now, deps },
  );

  const { mineAll, askingOf, ownPromptOnly } = deriveInboxAsking(
    state,
    meId,
    now,
    scope === "mine" ? scoped : undefined,
  );

  const belowFold =
    membership?.belowFold ?? (new Set<string>() as ReadonlySet<string>);
  const placeRowWithOverlays = (s: InboxSession): InboxRowPlacement => {
    const base = sharedPlacementOf(
      s,
      deriveLiveAt(liveFactsOf(s), now),
      askingOf(s),
      epoch,
    );
    let bucket = base.bucket;
    let work_state = base.work_state;
    if (
      (bucket === "needs_input" || bucket === "done" || bucket === "dormant") &&
      !s.inbox_snoozed_until &&
      inFlight(s._id)
    ) {
      bucket = "working";
      work_state = "working";
    } else if (bucket === "questions" && inFlight(s._id) && ownPromptOnly(s)) {
      bucket = "working";
      work_state = "working";
    } else if (bucket === "new" && deps.pendingSendIds.has(s._id)) {
      bucket = "working";
      work_state = "working";
    }
    return { bucket, work_state, below_fold: belowFold.has(s._id) };
  };

  const placements = new Map<string, InboxRowPlacement>();
  for (const s of Object.values(visibleSessions)) {
    if (isMemberCandidate(s)) placements.set(s._id, placeRowWithOverlays(s));
  }
  if (membership) {
    for (const id of membership.members) {
      const row = placements.has(id) ? undefined : scoped[id];
      if (row) placements.set(id, placeRowWithOverlays(row));
    }
  }
  rideLeadPlacements(placements, (id) => scoped[id]);

  const focusedRow = focusedId ? visibleSessions[focusedId] : undefined;
  const focusedChild =
    focusedRow && isOrphanOrSubagent(focusedRow) ? focusedRow : null;
  if (focusedChild)
    placements.set(focusedChild._id, placeRowWithOverlays(focusedChild));
  const activeKeyed: RankedSession[] = [];
  const dismissed: InboxSession[] = [];
  const stashed: InboxSession[] = [];
  const snoozed: InboxSession[] = [];
  const stashedIds = new Set<string>();
  const childRows: InboxSession[] = [];
  for (const s of Object.values(visibleSessions)) {
    const p = placements.get(s._id) ?? null;

    if (!p && isOrphanOrSubagent(s)) {
      childRows.push(s);
      continue;
    }

    const setAside = p
      ? p.bucket === "dismissed" ||
        p.bucket === "stashed" ||
        p.bucket === "snoozed" ||
        p.bucket === "hidden"
      : isSessionHidden(s);

    if (!setAside)
      activeKeyed.push({
        s,
        rank: sessionSortRank(s, p),
        key: sessionSortKey(s, p, now),
      });
    if (p ? p.bucket === "dismissed" : isSessionDismissed(s)) dismissed.push(s);
    if (p ? p.bucket === "stashed" : isSessionStashed(s)) {
      stashed.push(s);
      stashedIds.add(s._id);
    }
    if (p?.bucket === "snoozed") snoozed.push(s);
  }

  const nestRootMemo = new Map<string, string | null>();
  const nestRootOf = (s: InboxSession): string | null => {
    if (!isOrphanOrSubagent(s) || !nestParentIdOf(s)) return s._id;
    const known = nestRootMemo.get(s._id);
    if (known !== undefined) return known;
    nestRootMemo.set(s._id, null);
    const parent = scoped[nestParentIdOf(s) ?? ""];
    const root = parent ? nestRootOf(parent) : null;
    nestRootMemo.set(s._id, root);
    return root;
  };
  for (const s of childRows) {
    const root = nestRootOf(s);
    const ridesStash =
      root !== null && stashedIds.has(root) && !s.inbox_killed_at;
    const hidden =
      ridesStash ||
      !!s.inbox_killed_at ||
      !!s.inbox_stashed_at ||
      (s.inbox_snoozed_until ?? 0) > now;
    if (!hidden)
      activeKeyed.push({
        s,
        rank: sessionSortRank(s, null),
        key: sessionSortKey(s, null, now),
      });
    if (root !== null && (ridesStash || isSessionStashed(s))) stashed.push(s);
  }
  activeKeyed.sort(compareRankedSessions);
  const sorted = activeKeyed.map((x) => x.s);

  const listedDismissed = new Set(dismissed.map((s) => s._id));
  const listKilled = (s: InboxSession | undefined) => {
    if (
      !s ||
      !(s.inbox_killed_at || isClosedSession(s)) ||
      listedDismissed.has(s._id) ||
      isOrphanOrSubagent(s)
    )
      return;
    listedDismissed.add(s._id);
    dismissed.push(s);
  };
  const killedHorizon = now - KILLED_RECENT_MS;
  for (const s of Object.values(scoped))
    if ((s.inbox_killed_at ?? 0) >= killedHorizon) listKilled(s);
  for (const id of state.killedShelf?.ids ?? []) listKilled(scoped[id]);
  const retiredAt = (s: InboxSession) =>
    s.inbox_dismissed_at || s.inbox_killed_at || 0;
  dismissed.sort((a, b) => retiredAt(b) - retiredAt(a));
  stashed.sort((a, b) => (b.inbox_stashed_at || 0) - (a.inbox_stashed_at || 0));
  snoozed.sort(
    (a, b) => (a.inbox_snoozed_until || 0) - (b.inbox_snoozed_until || 0),
  );
  const allIds = new Set(sorted.map((s) => s._id));

  const nestWorkers = nestsWorkers(state.clientState.ui);
  const nestParentOf = inboxNestParentOf(sorted, nestWorkers);
  const subsByParent = new Map<string, InboxSession[]>();
  const roleSessionsByLead = new Map<string, number>();
  const roleRidden = new Set<string>();
  const nestedUnder = new Map<string, string>();
  const spawnedPresent: Array<{
    s: InboxSession;
    parent: string;
    nested: boolean;
    needsYou: boolean;
  }> = [];
  for (const s of sorted) {
    const nestParent = nestParentOf(s);
    if (!nestParent || !allIds.has(nestParent)) continue;
    if (nestWorkers && isSpawnedWorker(s)) {
      const own = placements.get(s._id)?.bucket ?? null;
      const needsYou = own
        ? workerNeedsYou(own)
        : sessionWorkState(s, now) === "needs_input" || askingOf(s);
      const keepsOwnRow =
        isMemberCandidate(s) && (needsYou || own === "pinned");
      spawnedPresent.push({
        s,
        parent: nestParent,
        nested: !keepsOwnRow,
        needsYou,
      });
      if (keepsOwnRow) continue;
    } else if (isUnderRole(s)) {
      if (placements.get(nestParent)?.bucket === "dismissed") continue;
      roleRidden.add(s._id);
      roleSessionsByLead.set(
        nestParent,
        (roleSessionsByLead.get(nestParent) ?? 0) + 1,
      );
    } else if (isMemberCandidate(s)) {
      const own = placements.get(s._id)?.bucket;
      const lead = placements.get(nestParent)?.bucket;
      if (own !== lead) continue;
    }
    nestedUnder.set(s._id, nestParent);
    if (!subsByParent.has(nestParent)) subsByParent.set(nestParent, []);
    subsByParent.get(nestParent)!.push(s);
  }

  const topCardOf = (id: string) => {
    const seen = new Set<string>([id]);
    let cur = id;
    for (
      let p = nestedUnder.get(cur);
      p !== undefined;
      p = nestedUnder.get(cur)
    ) {
      if (seen.has(p)) return id;
      seen.add(p);
      cur = p;
    }
    return cur;
  };
  for (const [parent, subs] of nestWorkers ? [...subsByParent] : []) {
    if (!nestedUnder.has(parent) || roleRidden.has(parent)) continue;
    const top = topCardOf(parent);
    if (top === parent) continue;
    const move = subs.filter(
      (sub) => !roleRidden.has(sub._id) && isSpawnedWorker(sub),
    );
    if (move.length === 0) continue;
    const stay = subs.filter((sub) => !move.includes(sub));
    if (stay.length) subsByParent.set(parent, stay);
    else subsByParent.delete(parent);
    if (!subsByParent.has(top)) subsByParent.set(top, []);
    subsByParent.get(top)!.push(...move);
  }

  const focusedParent = focusedId ? nestedUnder.get(focusedId) : undefined;
  const focusedTop = focusedParent ? topCardOf(focusedParent) : undefined;
  const focusedSiblings = focusedParent
    ? subsByParent.get(focusedParent)
    : undefined;
  if (
    focusedParent &&
    focusedTop &&
    focusedTop !== focusedParent &&
    focusedSiblings?.some((sub) => sub._id === focusedId)
  ) {
    const stay = focusedSiblings.filter((sub) => sub._id !== focusedId);
    if (stay.length) subsByParent.set(focusedParent, stay);
    else subsByParent.delete(focusedParent);
    if (!subsByParent.has(focusedTop)) subsByParent.set(focusedTop, []);
    subsByParent
      .get(focusedTop)!
      .push(scoped[focusedId!] ?? visibleSessions[focusedId!]);
  }
  const workerCountByParent = new Map<string, number>();
  const workersNeedingYouByParent = new Map<string, InboxSession[]>();
  for (const w of spawnedPresent) {
    const top = topCardOf(w.parent);
    workerCountByParent.set(top, (workerCountByParent.get(top) ?? 0) + 1);
    if (!w.needsYou) continue;
    if (!workersNeedingYouByParent.has(top))
      workersNeedingYouByParent.set(top, []);
    workersNeedingYouByParent.get(top)!.push(w.s);
  }
  for (const subs of subsByParent.values()) {
    subs.sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
  }
  const forksByParent = new Map<string, InboxSession[]>();
  for (const s of sorted) {
    if (s.forked_from && allIds.has(s.forked_from)) {
      if (!forksByParent.has(s.forked_from))
        forksByParent.set(s.forked_from, []);
      forksByParent.get(s.forked_from)!.push(s);
    }
  }
  for (const forks of forksByParent.values()) {
    forks.sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
  }
  const subsWithParent = nestedSessionIds(subsByParent);
  const isTop = (s: InboxSession) =>
    !subsWithParent.has(s._id) && !roleRidden.has(s._id);

  const isOrphanSubagent = (s: InboxSession) =>
    isOrphanOrSubagent(s) && !subsWithParent.has(s._id) && s !== focusedChild;

  const isLooseTeamWorker = (s: InboxSession) =>
    isAgentTeamWorker(s) && !subsWithParent.has(s._id) && !s.is_pinned;
  const isFlat = (s: InboxSession) =>
    isTop(s) && !isOrphanSubagent(s) && !isLooseTeamWorker(s);

  const tally = { shown: emptyInboxTally(), folded: emptyInboxTally() };
  if (membership) {
    for (const id of membership.members) {
      const p = placements.get(id);
      if (!p || p.bucket === "hidden") continue;
      (p.below_fold ? tally.folded : tally.shown)[p.bucket]++;
    }
  }

  const digestEntries: Array<readonly [string, InboxBucket, boolean]> = [];
  if (membership) {
    for (const id of membership.members) {
      const p = placements.get(id);
      if (p) digestEntries.push([id, p.bucket, p.below_fold]);
    }
  }
  const set_digest = digestProjection(digestEntries);

  const isEngagedBlank = (s: InboxSession) =>
    deps.pendingCreateIds.has(s._id) ||
    overlaysAffecting(s._id, deps).some(
      (o) =>
        (o === "focused" && !(s._landing && !isConvexId(s._id))) ||
        o === "draft_blank",
    );
  const holds =
    state.newSessionHolds ?? (EMPTY_PLACEMENT_OBJ as Record<string, number>);
  const questions: InboxSession[] = [];
  const pinned: InboxSession[] = [];
  const newSessions: InboxSession[] = [];
  const needsInput: InboxSession[] = [];
  const done: InboxSession[] = [];
  const dormant: InboxSession[] = [];
  const working: InboxSession[] = [];
  for (const s of sorted) {
    if (!isFlat(s)) continue;
    let b: InboxBucket | null = placements.get(s._id)?.bucket ?? null;
    if (b === null) {
      if (isConvexId(s._id)) continue;
      b =
        (s.message_count ?? 0) > 0 || deps.pendingSendIds.has(s._id)
          ? "working"
          : "new";
    }

    if ((holds[s._id] ?? 0) > now && HELD_IN_NEW.has(b)) {
      newSessions.push(s);
      continue;
    }
    switch (b) {
      case "questions":
        questions.push(s);
        break;
      case "pinned":
        pinned.push(s);
        break;
      case "new":
        if (isEngagedBlank(s)) newSessions.push(s);
        break;
      case "needs_input":
        if (waitsOnViewer(s, meId)) needsInput.push(s);
        else dormant.push(s);
        break;
      case "done":
        done.push(s);
        break;
      case "dormant":
        dormant.push(s);
        break;
      case "working":
        working.push(s);
        break;
      default:
        break;
    }
  }

  const questionIds = new Set(questions.map((s) => s._id));
  for (const s of Object.values(mineAll)) {
    if (questionIds.has(s._id) || allIds.has(s._id)) continue;
    if (!askingOf(s)) continue;
    if (s.inbox_killed_at || s.inbox_dismissed_at || s.inbox_snoozed_until)
      continue;
    if (rollupParentIdOf(s)) continue;

    if (isUnderRole(s)) continue;
    questionIds.add(s._id);
    questions.push(s);
  }
  const isQuestion = questionPredicate(questionIds);

  const counts: Record<InboxSectionKey, number> = {
    questions: questions.length,
    pinned: pinned.length,
    newSessions: newSessions.length,
    needsInput: needsInput.length,
    done: done.length,
    dormant: dormant.length,
    working: working.length,
  };

  const sectionOfCard = new Map<string, InboxSectionKey>();
  for (const [k, list] of [
    ["questions", questions],
    ["pinned", pinned],
    ["newSessions", newSessions],
    ["needsInput", needsInput],
    ["done", done],
    ["dormant", dormant],
    ["working", working],
  ] as const) {
    for (const s of list) sectionOfCard.set(s._id, k);
  }
  for (const id of subsWithParent) {
    if (roleRidden.has(id)) continue;
    const worker = scoped[id];
    if (nestWorkers && worker && isSpawnedWorker(worker)) {
      if (!isMemberCandidate(worker)) continue;
      const k = sectionOfCard.get(topCardOf(id));
      if (k) counts[k]++;
      continue;
    }
    const b = placements.get(id)?.bucket;
    const row = b === "needs_input" ? state.sessions[id] : undefined;
    const k =
      b === "needs_input" && row && !waitsOnViewer(row, meId)
        ? "dormant"
        : b
          ? SECTION_OF_BUCKET[b]
          : undefined;
    if (k) counts[k]++;
  }

  pinned.sort((a, b) => {
    const at = a.inbox_pinned_at ?? 0;
    const bt = b.inbox_pinned_at ?? 0;
    if (at !== bt) return at - bt;
    return a._id < b._id ? -1 : a._id > b._id ? 1 : 0;
  });
  newSessions.sort(
    (a, b) => (a.is_connected ? 1 : 0) - (b.is_connected ? 1 : 0),
  );

  const sortTimeOf = (s: InboxSession) =>
    sessionSortTime(s, placements.get(s._id) ?? null, now).at;
  const sortKeyOf = (s: InboxSession) =>
    sessionSortTime(s, placements.get(s._id) ?? null, now).key;

  const settledQueueOrder = (a: InboxSession, b: InboxSession) =>
    compareDeferred(a, b) || sortTimeOf(a) - sortTimeOf(b);
  questions.sort(settledQueueOrder);
  needsInput.sort(settledQueueOrder);
  done.sort(settledQueueOrder);

  dormant.sort(settledQueueOrder);

  const prev = memo?.val;
  const placementsOut =
    prev && samePlacements(prev.placements, placements)
      ? prev.placements
      : placements;
  const tallyOut = prev && sameTally(prev.tally, tally) ? prev.tally : tally;
  const val: PlacedInbox = {
    epoch,
    scope,
    showOld,
    visibleSessions,
    oldCount,
    placements: placementsOut,
    tally: tallyOut,
    truncated: reuseArray(
      prev?.truncated,
      membership?.truncated ?? EMPTY_TRUNCATED,
    ),
    set_digest,
    sorted: reuseArray(
      prev?.sorted,
      sorted.filter((s) => !isOrphanSubagent(s) && !isLooseTeamWorker(s)),
    ),
    questions: reuseArray(prev?.questions, questions),
    pinned: reuseArray(prev?.pinned, pinned),
    newSessions: reuseArray(prev?.newSessions, newSessions),
    needsInput: reuseArray(prev?.needsInput, needsInput),
    done: reuseArray(prev?.done, done),
    dormant: reuseArray(prev?.dormant, dormant),
    working: reuseArray(prev?.working, working),
    stashed: reuseArray(prev?.stashed, stashed),
    snoozed: reuseArray(prev?.snoozed, snoozed),
    dismissed: reuseArray(prev?.dismissed, dismissed),
    subsByParent: reuseArrayMap(prev?.subsByParent, subsByParent),
    forksByParent: reuseArrayMap(prev?.forksByParent, forksByParent),
    isQuestion,
    counts,
    roleSessionsByLead:
      prev && sameCounts(prev.roleSessionsByLead, roleSessionsByLead)
        ? prev.roleSessionsByLead
        : roleSessionsByLead,
    workerCountByParent:
      prev && sameCounts(prev.workerCountByParent, workerCountByParent)
        ? prev.workerCountByParent
        : workerCountByParent,
    workersNeedingYouByParent: reuseArrayMap(
      prev?.workersNeedingYouByParent,
      workersNeedingYouByParent,
    ),
  };

  if (
    process.env.NODE_ENV !== "production" &&
    membership &&
    claimParityCheck(now)
  ) {
    assertPlacementParity(state, {
      scope,
      focusedId,
      epoch,
      now,
      scoped,
      askingOf,
      inFlight,
      placements,
      membership,
    });
  }

  rememberPlaced(slot, { key, sessions: state.sessions, val });
  return val;
}

function assertPlacementParity(
  state: PlaceInboxState,
  ctx: {
    scope: "mine" | "team";
    focusedId: string | null;
    epoch: number;
    now: number;
    scoped: Record<string, InboxSession>;
    askingOf: (s: InboxSession) => boolean;
    inFlight: (id: string) => boolean;
    placements: Map<string, InboxRowPlacement>;
    membership: InboxMembership;
  },
): void {
  try {
    const { proj } = projectReplicaInbox(state, {
      scope: ctx.scope,
      focusedId: ctx.focusedId,
      epoch: ctx.epoch,
      now: ctx.now,
      scoped: ctx.scoped,
      askingOf: ctx.askingOf,
    });

    const pure = new Map<
      string,
      { bucket: InboxBucket; below_fold: boolean }
    >();
    for (const [id, p] of proj.placements) {
      const overlay = ctx.inFlight(id) ? ctx.placements.get(id) : undefined;
      pure.set(id, {
        bucket: overlay?.bucket ?? p.bucket,
        below_fold: p.below_fold,
      });
    }
    rideLeadPlacements(pure, (id) => ctx.scoped[id]);
    for (const [id, p] of pure) {
      if (ctx.inFlight(id)) continue;
      const mine = ctx.placements.get(id);
      if (!mine) {
        if (ctx.membership.members.has(id)) {
          console.error(
            `[placeInboxRows] parity: member ${id} missing from incremental placements`,
          );
        }
        continue;
      }
      if (mine.bucket !== p.bucket || mine.below_fold !== p.below_fold) {
        console.error(
          `[placeInboxRows] parity: ${id} incremental=${mine.bucket}/${mine.below_fold} full=${p.bucket}/${p.below_fold}`,
        );
      }
    }
  } catch (e) {
    console.error("[placeInboxRows] parity check failed to run", e);
  }
}

const HELD_IN_NEW: ReadonlySet<InboxBucket | null> =
  new Set<InboxBucket | null>(["working", "needs_input", "done", "dormant"]);
