import { mergeOverlayFacts } from "../../inbox-overlay-facts";
import type { PendingEntry } from "../../sync-protocol";
import {
  INBOX_FACT_FIELDS,
  INBOX_PROJECTION_FIELDS,
} from "@codecast/inbox/inboxFields";
import type {
  InboxBucket,
  InboxTally,
  InboxTruncation,
} from "@codecast/inbox/inboxProjection";
import type { WorkState } from "@codecast/sessions/workState";

export type InboxProjectionStamp = {
  bucket: InboxBucket;
  work_state: WorkState;
  asking: boolean;
  below_fold: boolean;

  bucket_stale_at: number | null;
  stale_bucket: InboxBucket | null;
};

export type SessionsProjectionSlot = {
  v: number;

  epoch: number;

  receivedAtMono: number;
  tally: { shown: InboxTally; folded: InboxTally };
  set_digest: string | null;
  truncated: InboxTruncation[];
  stamps: Record<string, InboxProjectionStamp>;
};

export const SESSIONS_PRESERVE_FIELDS: readonly string[] = [
  ...INBOX_FACT_FIELDS,

  "_postCreateBucketId",
];

export const SESSIONS_STRIP_FIELDS: readonly string[] = [
  ...INBOX_PROJECTION_FIELDS,
];

export function sessionIdsWithPending(
  pending: Record<string, PendingEntry>,
): Set<string> {
  const ids = new Set<string>();
  for (const key in pending) {
    if (key.startsWith("sessions:")) ids.add(key.split(":", 2)[1]);
  }
  return ids;
}

let _heldOverlayFacts: Record<
  string,
  Record<string, Record<string, unknown>>
> = {};

export function applyHeldOverlayFacts(
  sessions: Record<string, unknown>,
  pending: Record<string, PendingEntry>,
): Record<string, PendingEntry> {
  for (const scope in _heldOverlayFacts) {
    const held = _heldOverlayFacts[scope];
    for (const id in held) {
      const target = sessions[id] as Record<string, unknown> | undefined;
      if (!target) continue;
      pending = mergeOverlayFacts(target, held[id], pending);
      delete held[id];
    }
  }
  return pending;
}

export function __resetHeldOverlayFactsForTests(): void {
  _heldOverlayFacts = {};
}

export const SYNC_ACTIVITY_FIELDS: ReadonlySet<string> = new Set([
  "sessions",
  "sessionDecisions",
]);

export function holdOverlayFacts(
  scopeKey: string,
  held: Record<string, Record<string, unknown>>,
): void {
  _heldOverlayFacts[scopeKey] = held;
}

type HeldOverlayFacts = Record<string, Record<string, Record<string, unknown>>>;

const copyHeldOverlayFacts = (facts: HeldOverlayFacts): HeldOverlayFacts =>
  Object.fromEntries(
    Object.entries(facts).map(([scope, held]) => [scope, { ...held }]),
  );

export function __heldOverlayFactsWindowSlots() {
  return {
    fresh: () => ({ _heldOverlayFacts: {} as HeldOverlayFacts }),
    get: () => ({ _heldOverlayFacts: copyHeldOverlayFacts(_heldOverlayFacts) }),
    set: (s: { _heldOverlayFacts: HeldOverlayFacts }): void => {
      _heldOverlayFacts = copyHeldOverlayFacts(s._heldOverlayFacts);
    },
  };
}
