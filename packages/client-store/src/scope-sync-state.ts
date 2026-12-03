import type { ScopeRecords } from "./scope-commit";
export type ScopeState =
  | "not_subscribed"
  | "subscribing"
  | "backfilling"
  | "refilling"
  | "settling"
  | "live"
  | "breaker"
  | "evicted"
  | "revoked";

export type ScopeSnapshotCursor = {
  t: number;
  c: number | null;
  s: string[];
  n: number;
  w: number | null;
};

export type ScopeRequest =
  | { kind: "page"; after: ScopeSnapshotCursor | null }
  | { kind: "settle"; anchor: number; from: number }
  | { kind: "range"; from: number };

export type ScopeEntry = {
  state: ScopeState;
  teamId: string | null;
  attempt: string | null;
  v: number;
  anchor: number | null;
  windowFloor: number | null;
  latestHead: number;
  latestFloor: number;
  request: ScopeRequest | null;
  authWait: boolean;
  authFails: number;
  authRetryAt: number | null;
  fails: number;
  retryAt: number;
  tombstoned: boolean;
  denyUntil: number | null;
};

export type ScopeEvent =
  | { type: "SUBSCRIBE"; now: number; teamId: string | null }
  | {
      type: "HEAD";
      position: number;
      floor: number;
      v: number;
      cursor: number | null;
      attempt: string;
    }
  | {
      type: "PAGE";
      attempt: string;
      anchor: number;
      windowFloor: number | null;
      next: ScopeSnapshotCursor | null;
    }
  | { type: "SETTLE_MORE"; attempt: string; nextFrom: number }
  | { type: "COMMITTED"; attempt: string; position: number; hasMore: boolean }
  | { type: "RESTART"; attempt: string; nextAttempt: string; v: number }
  | { type: "UNAUTHENTICATED"; attempt: string; now: number }
  | { type: "AUTH_RESTORED"; now: number; edge: boolean }
  | { type: "REPLY_OK"; attempt: string }
  | {
      type:
        | "HEADS_UNAUTHENTICATED"
        | "LEGACY_TEAM_CURSOR_FOUND"
        | "LATE_COMMIT";
    }
  | { type: "FAILED"; attempt: string; now: number; random: number }
  | {
      type: "COMMIT_FAILED";
      attempt: string;
      now: number;
      random: number;
      reason: "fence" | "delta_refused" | "storage";
      nextAttempt: string;
    }
  | {
      type: "COOLDOWN_ELAPSED";
      cursor: number | null;
      attempt: string;
      now: number;
      edge: boolean;
    }
  | { type: "MISSING_IN_SWEEP" | "SCOPE_REMOVED"; now: number }
  | { type: "EVICT" | "CLEAR_DENIAL" | "DEMOTED" | "PROMOTED" | "SIGN_OUT" }
  | {
      type: "HYDRATED_FROM_DISK";
      tombstone?: { teamId: string | null; denyUntil: number | null };
    }
  | { type: "SQLITE_ROTATED"; attempt: string };

export const initialScope: ScopeEntry = {
  state: "not_subscribed",
  teamId: null,
  attempt: null,
  v: 1,
  anchor: null,
  windowFloor: null,
  latestHead: 0,
  latestFloor: 0,
  request: null,
  authWait: false,
  authFails: 0,
  authRetryAt: null,
  fails: 0,
  retryAt: 0,
  tombstoned: false,
  denyUntil: null,
};

export function scopeMachineFromDisk(
  records: ScopeRecords,
): Record<string, ScopeEntry> {
  const scopes = new Set([
    ...Object.keys(records.cursors),
    ...Object.keys(records.tombstones),
  ]);
  return Object.fromEntries(
    [...scopes].map((scope) => [
      scope,
      transitionScope(initialScope, {
        type: "HYDRATED_FROM_DISK",
        tombstone: records.tombstones[scope],
      }),
    ]),
  );
}

export function isSubscribed(entry: ScopeEntry | undefined): boolean {
  return (
    !!entry &&
    [
      "subscribing",
      "refilling",
      "settling",
      "backfilling",
      "live",
      "breaker",
    ].includes(entry.state)
  );
}

function resetAuth() {
  return { authWait: false, authFails: 0, authRetryAt: null } as const;
}

function clearRequest(entry: ScopeEntry): ScopeEntry {
  return {
    ...entry,
    ...resetAuth(),
    attempt: null,
    anchor: null,
    windowFloor: null,
    request: null,
  };
}

function refill(entry: ScopeEntry, attempt: string, v = entry.v): ScopeEntry {
  return {
    ...clearRequest(entry),
    state: "refilling",
    attempt,
    v,
    request: { kind: "page", after: null },
    fails: 0,
    retryAt: 0,
  };
}

function range(entry: ScopeEntry, attempt: string, from: number): ScopeEntry {
  return {
    ...clearRequest(entry),
    state: "backfilling",
    windowFloor: entry.windowFloor,
    attempt,
    request: { kind: "range", from },
    fails: 0,
    retryAt: 0,
  };
}

export function transitionScope(
  entry: ScopeEntry,
  event: ScopeEvent,
): ScopeEntry {
  switch (event.type) {
    case "HEADS_UNAUTHENTICATED":
    case "LEGACY_TEAM_CURSOR_FOUND":
    case "LATE_COMMIT":
      return entry;
    case "REPLY_OK":
      if (entry.attempt !== event.attempt || (!entry.authFails && !entry.fails))
        return entry;
      return { ...entry, ...resetAuth(), fails: 0, retryAt: 0 };
    case "SIGN_OUT":
      return initialScope;
    case "HYDRATED_FROM_DISK":
      return event.tombstone
        ? {
            ...initialScope,
            ...event.tombstone,
            state: "revoked",
            tombstoned: true,
          }
        : { ...initialScope, teamId: entry.teamId };
    case "SUBSCRIBE":
      if (isSubscribed(entry))
        return event.teamId !== null && event.teamId !== entry.teamId
          ? { ...entry, teamId: event.teamId }
          : entry;
      if (entry.denyUntil !== null && event.now < entry.denyUntil) return entry;
      return {
        ...entry,
        state: "subscribing",
        teamId: event.teamId ?? entry.teamId,
      };
    case "HEAD": {
      if (!isSubscribed(entry)) return entry;
      const head =
        entry.latestHead === event.position && entry.latestFloor === event.floor
          ? entry
          : { ...entry, latestHead: event.position, latestFloor: event.floor };
      if (head.state === "breaker") return { ...head, v: event.v };
      if (head.state !== "subscribing" && head.v !== event.v)
        return refill(head, event.attempt, event.v);
      if (head.state === "refilling" || head.state === "settling") return head;
      const next =
        head.state === "subscribing"
          ? { ...head, v: event.v, tombstoned: false, denyUntil: null }
          : head;
      if (
        (event.cursor === null && event.position > 0) ||
        (event.cursor !== null && event.floor > event.cursor)
      )
        return refill(next, event.attempt);
      if (next.state === "backfilling") return next;
      if (event.cursor !== null && event.cursor < event.position)
        return range(next, event.attempt, event.cursor);
      return next.state === "live" ? next : { ...next, state: "live" };
    }
    case "PAGE":
      if (entry.state !== "refilling" || entry.attempt !== event.attempt)
        return entry;
      return {
        ...entry,
        ...resetAuth(),
        fails: 0,
        retryAt: 0,
        anchor: event.anchor,
        windowFloor: event.windowFloor,
        state: event.next ? "refilling" : "settling",
        request: event.next
          ? { kind: "page", after: event.next }
          : { kind: "settle", anchor: event.anchor, from: event.anchor },
      };
    case "SETTLE_MORE":
      if (
        entry.state !== "settling" ||
        entry.attempt !== event.attempt ||
        entry.anchor === null
      )
        return entry;
      return {
        ...entry,
        ...resetAuth(),
        fails: 0,
        retryAt: 0,
        request: { kind: "settle", anchor: entry.anchor, from: event.nextFrom },
      };
    case "COMMITTED":
      if (
        entry.attempt !== event.attempt ||
        !["settling", "backfilling"].includes(entry.state)
      )
        return entry;
      if (event.hasMore || entry.latestHead > event.position)
        return range(entry, event.attempt, event.position);
      return {
        ...clearRequest(entry),
        windowFloor: entry.windowFloor,
        state: "live",
        fails: 0,
        retryAt: 0,
      };
    case "RESTART":
      return entry.attempt === event.attempt
        ? refill(entry, event.nextAttempt, event.v)
        : entry;
    case "UNAUTHENTICATED": {
      if (entry.attempt !== event.attempt || !entry.request) return entry;
      const authFails = entry.authFails + 1;
      return {
        ...entry,
        authWait: true,
        authFails,
        authRetryAt:
          authFails > 6
            ? null
            : event.now + (authFails === 1 ? 0 : 1000 * 2 ** (authFails - 2)),
      };
    }
    case "AUTH_RESTORED":
      if (event.edge)
        return entry.authFails === 0 ? entry : { ...entry, ...resetAuth() };
      if (
        !entry.authWait ||
        entry.authRetryAt === null ||
        event.now < entry.authRetryAt
      )
        return entry;
      return { ...entry, authWait: false };
    case "COMMIT_FAILED":
      if (entry.attempt !== event.attempt || event.reason === "fence")
        return entry;
      if (event.reason === "delta_refused")
        return refill(entry, event.nextAttempt);
      return transitionScope(entry, { ...event, type: "FAILED" });
    case "FAILED": {
      if (entry.attempt !== event.attempt) return entry;
      const fails = entry.fails + 1;
      if (fails >= 5)
        return {
          ...clearRequest(entry),
          state: "breaker",
          fails,
          retryAt: event.now + 300_000,
        };
      return {
        ...entry,
        ...resetAuth(),
        fails,
        retryAt:
          event.now +
          Math.round(1000 * 2 ** (fails - 1) * (0.8 + event.random * 0.4)),
      };
    }
    case "COOLDOWN_ELAPSED": {
      if (
        entry.state !== "breaker" ||
        (!event.edge && event.now < entry.retryAt)
      )
        return entry;
      const next =
        event.cursor === null || entry.latestFloor > event.cursor
          ? refill(entry, event.attempt)
          : range(entry, event.attempt, event.cursor);
      return { ...next, fails: 4 };
    }
    case "MISSING_IN_SWEEP":
    case "SCOPE_REMOVED":
      return isSubscribed(entry)
        ? {
            ...clearRequest(entry),
            state: "revoked",
            tombstoned: true,
            denyUntil: event.now + 300_000,
          }
        : entry;
    case "EVICT":
      return isSubscribed(entry)
        ? { ...clearRequest(entry), state: "evicted" }
        : entry;
    case "CLEAR_DENIAL":
      if (entry.denyUntil === null && entry.state !== "revoked") return entry;
      return {
        ...entry,
        denyUntil: null,
        state: entry.state === "revoked" ? "not_subscribed" : entry.state,
      };
    case "SQLITE_ROTATED":
      return isSubscribed(entry) && entry.state !== "subscribing"
        ? refill(entry, event.attempt)
        : entry;
    case "DEMOTED":
    case "PROMOTED":
      return isSubscribed(entry)
        ? { ...clearRequest(entry), state: "subscribing", retryAt: 0, fails: 0 }
        : entry;
  }
}
