import { rootRollupParentId } from "../../../lib/child-prompt";
import {
  type QuestionResolutions,
  pendingDecisionConvIds,
  sessionHasOpenQuestion,
} from "../../../lib/decisionQueue";
import { liveFactsOf } from "@codecast/inbox/session-liveness";
import {
  type InboxOverlayState,
  BLOCKED_REVIVE_TTL_MS,
} from "../../inboxOverlays";
import type { InboxSession } from "../../inboxStore";
import type { SessionDecisionItem } from "../../slices/decisions-slice";
import type { Message } from "../../slices/messages-slice";
import {
  type RailPlacement,
  isMemberCandidate,
  isForeignRow,
  projectableRowOf,
} from "../utils/row-adapters";
import { sessionSortTime } from "../utils/session-rank";
import { filterInboxScope, teamInboxIdsOf } from "./inbox-membership";
import { FNV1A32_OFFSET, fnv1a32Update } from "@codecast/hash/fnv1a32";
import {
  type InboxBucket,
  type InboxTally,
  type InboxTruncation,
  rowLiveDeadlines,
  childAskingAt,
  projectInbox,
  type ProjectableInboxRow,
  deriveLiveAt,
} from "@codecast/inbox/inboxProjection";
import type { WorkState } from "@codecast/sessions/workState";

export type InboxRowPlacement = {
  bucket: InboxBucket;
  work_state: WorkState;
  below_fold: boolean;
};

export type InboxSectionKey =
  | "questions"
  | "pinned"
  | "newSessions"
  | "needsInput"
  | "done"
  | "dormant"
  | "working";

export const SECTION_OF_BUCKET: Partial<Record<InboxBucket, InboxSectionKey>> =
  {
    questions: "questions",
    pinned: "pinned",
    new: "newSessions",
    needs_input: "needsInput",
    done: "done",
    dormant: "dormant",
    working: "working",
  };

export interface PlacedInbox {
  epoch: number;
  scope: "mine" | "team";
  showOld: boolean;

  visibleSessions: Record<string, InboxSession>;

  oldCount: number;

  placements: Map<string, InboxRowPlacement>;

  tally: { shown: InboxTally; folded: InboxTally };
  truncated: InboxTruncation[];

  set_digest: string;

  sorted: InboxSession[];

  questions: InboxSession[];
  pinned: InboxSession[];
  newSessions: InboxSession[];
  needsInput: InboxSession[];
  done: InboxSession[];
  dormant: InboxSession[];
  working: InboxSession[];
  stashed: InboxSession[];
  snoozed: InboxSession[];
  dismissed: InboxSession[];
  subsByParent: Map<string, InboxSession[]>;
  forksByParent: Map<string, InboxSession[]>;

  isQuestion: (s: InboxSession) => boolean;

  counts: Record<InboxSectionKey, number>;

  roleSessionsByLead: Map<string, number>;

  workerCountByParent: Map<string, number>;

  workersNeedingYouByParent: Map<string, InboxSession[]>;
}

export function sectionHeaderCount(
  shown: readonly InboxSession[],
  full: readonly InboxSession[],
  placedCount: number,
  showSubagents: boolean,
): number | undefined {
  if (shown.length !== full.length) return undefined;
  return showSubagents ? placedCount : shown.length;
}

export type KilledShelf = {
  ids: readonly string[];
  cursor: string | null;
  closedCursor: string | null;

  complete: boolean;
  killedDone: boolean;
  closedDone: boolean;
  loading: boolean;
};

export const EMPTY_KILLED_SHELF: KilledShelf = {
  ids: [],
  cursor: null,
  closedCursor: null,
  complete: false,
  killedDone: false,
  closedDone: false,
  loading: false,
};

export const KILLED_RECENT_MS = 7 * 24 * 60 * 60 * 1000;

export type PlaceInboxState = {
  sessions: Record<string, InboxSession>;
  killedShelf?: Pick<KilledShelf, "ids">;
  sessionsWithQueuedMessages: Set<string>;
  pendingMessages: Record<string, Message[]>;
  clientState: {
    ui?: {
      inbox_scope?: "mine" | "team";
      inbox_show_old?: boolean;
      modern_style?: boolean;
      modern_focused?: boolean;
      active_team_id?: string | null;
    };
  };
  currentUser?: { _id?: unknown } | null;
  teamInboxIds?: ReadonlySet<string>;
  teamInboxIdSnapshot?: { team_id: string | null } | null;
  sessionsProjection?: Record<
    string,
    {
      epoch: number;
      receivedAtMono?: number;
      stamps?: Record<string, { bucket_stale_at?: number | null }>;
    }
  >;
  sessionDecisions?: Record<string, SessionDecisionItem>;
  questionResolutions?: QuestionResolutions;
  pendingSessionCreates?: Record<string, unknown>;
  blockedReviveRequestedAt?: Record<string, number>;
  livenessHeldAt?: number | null;
  currentSessionId?: string | null;

  newSessionHolds?: Record<string, number>;

  pending?: InboxOverlayState["pending"];
};

export function placedRailPlacement(
  placed: Pick<PlacedInbox, "placements">,
  id: string,
): RailPlacement | null {
  const p = placed.placements.get(id);
  return p ? { bucket: p.bucket, state: p.work_state } : null;
}

export const EMPTY_PLACEMENT_OBJ: Record<string, never> = {};

type PlacementDeadlineMemo = {
  sessions: PlaceInboxState["sessions"];
  revive: PlaceInboxState["blockedReviveRequestedAt"];
  stamps:
    | NonNullable<PlaceInboxState["sessionsProjection"]>[string]["stamps"]
    | undefined;
  now: number;
  validUntil: number;
  sig: string;
};

let _placementDeadlineMemo: PlacementDeadlineMemo | null = null;

export function placementDeadlineSig(
  state: PlaceInboxState,
  now: number,
): string {
  const revive = state.blockedReviveRequestedAt;
  const stamps = state.sessionsProjection?.["mine"]?.stamps;
  const memo = _placementDeadlineMemo;
  if (
    memo &&
    memo.sessions === state.sessions &&
    memo.revive === revive &&
    memo.stamps === stamps &&
    now >= memo.now &&
    now < memo.validUntil
  ) {
    return memo.sig;
  }
  let validUntil = Infinity;
  const passedDeadline = (at: number): boolean => {
    if (at <= now) return true;
    if (at < validUntil) validUntil = at;
    return false;
  };
  let h = FNV1A32_OFFSET;
  let n = 0;
  const mix = (tag: string, id: string) => {
    h = fnv1a32Update(h, tag + id);
    n++;
  };
  const sessions = state.sessions;
  for (const id in sessions) {
    const row = sessions[id];
    if (!row || !isMemberCandidate(row)) continue;

    let passed = 0;
    for (const d of rowLiveDeadlines(liveFactsOf(row)))
      if (d != null && passedDeadline(d)) passed++;
    if (passed > 0) mix(`l${passed}`, id);
    if (row.inbox_snoozed_until && passedDeadline(row.inbox_snoozed_until))
      mix("s", id);
    if (row._hasDraft) mix("d", id);
  }
  if (revive) {
    for (const id in revive) {
      if (!passedDeadline(revive[id] + BLOCKED_REVIVE_TTL_MS)) mix("r", id);
    }
  }
  if (stamps) {
    for (const id in stamps) {
      const at = stamps[id]?.bucket_stale_at;
      if (at != null && passedDeadline(at)) mix("b", id);
    }
  }
  const sig = `${n}:${h.toString(16)}`;
  _placementDeadlineMemo = { sessions, revive, stamps, now, validUntil, sig };
  return sig;
}

export type InboxAsking = {
  mineAll: Record<string, InboxSession>;
  askingOf: (s: InboxSession) => boolean;
  ownPromptOnly: (s: InboxSession) => boolean;
};

export function deriveInboxAsking(
  state: Pick<
    PlaceInboxState,
    "sessions" | "sessionDecisions" | "questionResolutions"
  >,
  meId: string | null,
  now: number,
  mineAll: Record<string, InboxSession> = filterInboxScope(
    state.sessions,
    "mine",
    meId,
  ),
): InboxAsking {
  const decisions =
    state.sessionDecisions ??
    (EMPTY_PLACEMENT_OBJ as Record<string, SessionDecisionItem>);
  const pendingDecide = pendingDecisionConvIds(decisions, meId);
  const asks = (s: InboxSession) => {
    if (pendingDecide.has(s._id)) return true;

    if (meId && isForeignRow(s, meId)) return false;
    return sessionHasOpenQuestion(s, state.questionResolutions);
  };
  const askingChildParents = new Set<string>();

  const liftable = (p: InboxSession | undefined) =>
    !!p && !p.inbox_stashed_at && !p.inbox_dismissed_at && !p.inbox_killed_at;
  for (const s of Object.values(mineAll)) {
    if (childAskingAt(s, now) && liftable(s)) askingChildParents.add(s._id);
    if (s.inbox_killed_at) continue;

    const parent = rootRollupParentId(s, mineAll);
    if (!parent || !asks(s)) continue;
    if (!liftable(mineAll[parent])) continue;
    askingChildParents.add(parent);
  }
  const askingOf = (s: InboxSession) =>
    asks(s) || askingChildParents.has(s._id);

  const ownPromptOnly = (s: InboxSession) =>
    !pendingDecide.has(s._id) &&
    !askingChildParents.has(s._id) &&
    !(meId && isForeignRow(s, meId)) &&
    sessionHasOpenQuestion(s, state.questionResolutions);
  return { mineAll, askingOf, ownPromptOnly };
}

export function projectReplicaInbox(
  state: PlaceInboxState,
  ctx: {
    scope: "mine" | "team";
    focusedId: string | null;
    epoch: number;
    now: number;
    scoped?: Record<string, InboxSession>;
    askingOf?: (s: InboxSession) => boolean;
  },
): {
  proj: ReturnType<typeof projectInbox<ProjectableInboxRow>>;

  rowById: Map<string, InboxSession>;

  adapted: Map<string, ProjectableInboxRow>;
} {
  const meId = state.currentUser?._id?.toString?.() ?? null;
  const scoped =
    ctx.scoped ??
    filterInboxScope(
      state.sessions,
      ctx.scope,
      meId,
      teamInboxIdsOf(state),
      ctx.focusedId,
    );
  const askingOf =
    ctx.askingOf ?? deriveInboxAsking(state, meId, ctx.now).askingOf;
  const adapted = new Map<string, ProjectableInboxRow>();
  const rowById = new Map<string, InboxSession>();
  for (const s of Object.values(scoped)) {
    if (!isMemberCandidate(s)) continue;
    rowById.set(s._id, s);
    adapted.set(
      s._id,
      projectableRowOf(s, deriveLiveAt(liveFactsOf(s), ctx.now)),
    );
  }
  const proj = projectInbox(adapted.values(), ctx.epoch, {
    asking: (id) => {
      const row = rowById.get(id);
      return row ? askingOf(row) : false;
    },
  });
  return { proj, rowById, adapted };
}

type PlacedMemoEntry = {
  key: unknown[];
  sessions: Record<string, InboxSession>;
  val: PlacedInbox;
};

const _placedMemo = new Map<string, PlacedMemoEntry>();

export const PLACED_MEMO_CAP = 8;

export const EMPTY_TRUNCATED: InboxTruncation[] = [];

export function reuseArray<T>(prev: readonly T[] | undefined, next: T[]): T[] {
  if (!prev || prev.length !== next.length) return next;
  for (let i = 0; i < next.length; i++) if (prev[i] !== next[i]) return next;
  return prev as T[];
}

export function reuseArrayMap<T>(
  prev: Map<string, T[]> | undefined,
  next: Map<string, T[]>,
): Map<string, T[]> {
  if (!prev || prev.size !== next.size) return next;
  for (const [k, arr] of next) {
    const p = prev.get(k);
    if (!p || reuseArray(p, arr) !== p) return next;
  }
  return prev;
}

const ORDER_STAMPS = [
  "is_connected",
  "inbox_pinned_at",
  "inbox_dismissed_at",
  "inbox_killed_at",
  "inbox_stashed_at",
  "inbox_snoozed_until",
] as const;

export function refreshPlacedRows(
  memo: { sessions: Record<string, InboxSession>; val: PlacedInbox },
  sessions: Record<string, InboxSession>,
  now: number,
): PlacedInbox | null {
  const prevRows = memo.sessions;
  const v = memo.val;
  const changed = new Map<string, InboxSession>();
  let n = 0;
  for (const id in sessions) {
    n++;
    const s = sessions[id];
    const p = prevRows[id];
    if (s === p) continue;
    if (!p) return null;
    const placement = v.placements.get(id) ?? null;
    const a = sessionSortTime(p, placement, now);
    const b = sessionSortTime(s, placement, now);
    if (a.at !== b.at || a.key !== b.key) return null;
    for (const f of ORDER_STAMPS)
      if ((p as any)[f] !== (s as any)[f]) return null;
    changed.set(id, s);
  }
  let prevN = 0;
  for (const _ in prevRows) prevN++;
  if (prevN !== n) return null;
  if (changed.size === 0) return v;
  const swap = (arr: InboxSession[]): InboxSession[] => {
    let out: InboxSession[] | null = null;
    for (let i = 0; i < arr.length; i++) {
      const next = changed.get(arr[i]._id);
      if (next && next !== arr[i]) (out ??= arr.slice())[i] = next;
    }
    return out ?? arr;
  };
  const swapMap = (
    m: Map<string, InboxSession[]>,
  ): Map<string, InboxSession[]> => {
    let out: Map<string, InboxSession[]> | null = null;
    for (const [k, arr] of m) {
      const next = swap(arr);
      if (next !== arr) (out ??= new Map(m)).set(k, next);
    }
    return out ?? m;
  };
  let visibleSessions = v.visibleSessions;
  for (const [id, s] of changed) {
    if (visibleSessions[id] && visibleSessions[id] !== s) {
      if (visibleSessions === v.visibleSessions)
        visibleSessions = { ...visibleSessions };
      visibleSessions[id] = s;
    }
  }
  return {
    ...v,
    visibleSessions,
    sorted: swap(v.sorted),
    questions: swap(v.questions),
    pinned: swap(v.pinned),
    newSessions: swap(v.newSessions),
    needsInput: swap(v.needsInput),
    done: swap(v.done),
    dormant: swap(v.dormant),
    working: swap(v.working),
    stashed: swap(v.stashed),
    snoozed: swap(v.snoozed),
    dismissed: swap(v.dismissed),
    subsByParent: swapMap(v.subsByParent),
    forksByParent: swapMap(v.forksByParent),
    workersNeedingYouByParent: swapMap(v.workersNeedingYouByParent),
  };
}

export function samePlacements(
  a: Map<string, InboxRowPlacement>,
  b: Map<string, InboxRowPlacement>,
): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [id, p] of b) {
    const q = a.get(id);
    if (
      !q ||
      q.bucket !== p.bucket ||
      q.work_state !== p.work_state ||
      q.below_fold !== p.below_fold
    )
      return false;
  }
  return true;
}

export function sameCounts(
  a: Map<string, number>,
  b: Map<string, number>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [k, n] of b) if (a.get(k) !== n) return false;
  return true;
}

export function sameTally(
  a: PlacedInbox["tally"],
  b: PlacedInbox["tally"],
): boolean {
  for (const lane of ["shown", "folded"] as const) {
    for (const bucket in b[lane]) {
      if (a[lane][bucket as InboxBucket] !== b[lane][bucket as InboxBucket])
        return false;
    }
  }
  return true;
}

export function questionPredicate(
  ids: ReadonlySet<string>,
): (session: InboxSession) => boolean {
  return (session) => ids.has(session._id);
}

let _lastParityCheckAt = 0;

export function claimParityCheck(now: number): boolean {
  if (now - _lastParityCheckAt <= 5_000) return false;
  _lastParityCheckAt = now;
  return true;
}

export function placedMemoEntry(slot: string): PlacedMemoEntry | undefined {
  return _placedMemo.get(slot);
}

export function rememberPlaced(slot: string, entry: PlacedMemoEntry): void {
  _placedMemo.set(slot, entry);
  if (_placedMemo.size > PLACED_MEMO_CAP) {
    const first = _placedMemo.keys().next().value;
    if (first !== undefined && first !== slot) _placedMemo.delete(first);
  }
}

export function resetPlacementMemo(): void {
  _placedMemo.clear();
  _lastParityCheckAt = 0;
  _placementDeadlineMemo = null;
}

type PlacementMemoSlots = {
  _placementDeadlineMemo: PlacementDeadlineMemo | null;
  _placedMemo: Map<string, PlacedMemoEntry>;
  _lastParityCheckAt: number;
};

export function __placementModelWindowSlots() {
  return {
    fresh: (): PlacementMemoSlots => ({
      _placementDeadlineMemo: null,
      _placedMemo: new Map(),
      _lastParityCheckAt: 0,
    }),
    get: (): PlacementMemoSlots => ({
      _placementDeadlineMemo,
      _placedMemo: new Map(_placedMemo),
      _lastParityCheckAt,
    }),
    set: (s: PlacementMemoSlots): void => {
      _placementDeadlineMemo = s._placementDeadlineMemo;
      _lastParityCheckAt = s._lastParityCheckAt;
      _placedMemo.clear();
      for (const [slot, entry] of s._placedMemo) _placedMemo.set(slot, entry);
    },
  };
}
