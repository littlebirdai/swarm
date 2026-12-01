import { describe, expect, test } from "bun:test";
import { readScopeHeads } from "../../hooks/sync-heads";
import {
  INITIAL_SCOPE_ENTRY,
  shouldSweepChunk,
  transitionScopeState,
  type ScopeMachineEntry,
} from "../slices/scope-subscription-machine";

describe("scope-subscription-machine", () => {
  test("new scope with positive head backfills before stamping cursor", () => {
    const subscribed = transitionScopeState(INITIAL_SCOPE_ENTRY, {
      type: "SUBSCRIBE",
      now: 1000,
    });
    expect(subscribed.next.state).toBe("subscribing");
    expect(subscribed.next.cursor).toBeNull();

    const head = transitionScopeState(subscribed.next, {
      type: "HEAD_RECEIVED",
      authState: "authenticated",
      headPosition: 12,
    });
    expect(head.next.state).toBe("backfilling");
    expect(head.next.cursor).toBeNull();
    expect(head.effects).toEqual([{ type: "FETCH_RANGE", from: 0 }]);

    const page1 = transitionScopeState(head.next, {
      type: "RANGE_APPLIED",
      authorized: true,
      appliedPosition: 5,
      headPosition: 12,
    });
    expect(page1.next.state).toBe("backfilling");
    expect(page1.next.cursor).toBe(5);
    expect(page1.next.appliedPosition).toBe(5);

    const page2 = transitionScopeState(page1.next, {
      type: "RANGE_APPLIED",
      authorized: true,
      appliedPosition: 12,
      headPosition: 12,
    });
    expect(page2.next.state).toBe("live");
    expect(page2.next.cursor).toBe(12);
    expect(page2.next.appliedPosition).toBe(12);

    const noop = transitionScopeState(page2.next, {
      type: "HEAD_RECEIVED",
      authState: "authenticated",
      headPosition: 12,
    });
    expect(noop.next).toBe(page2.next);
    expect(noop.effects).toEqual([]);
  });

  test("new scope with head 0 stamps cursor 0 and transitions directly to live", () => {
    const subscribed = transitionScopeState(INITIAL_SCOPE_ENTRY, {
      type: "SUBSCRIBE",
      now: 1000,
    });
    const head = transitionScopeState(subscribed.next, {
      type: "HEAD_RECEIVED",
      authState: "authenticated",
      headPosition: 0,
    });
    expect(head.next.state).toBe("live");
    expect(head.next.cursor).toBe(0);
    expect(head.effects).toEqual([{ type: "STAMP_CURSOR", position: 0 }]);
  });

  test("unauthenticated or unknown chunk never sweeps or revokes", () => {
    const live: ScopeMachineEntry = {
      state: "live",
      cursor: 5,
      appliedPosition: 5,
      tombstoned: false,
      denyUntil: null,
    };
    expect(readScopeHeads([], undefined).authState).toBe("unknown");
    expect(readScopeHeads([], { a: 1, v: 0, h: [] }).authState).toBe("unknown");
    expect(readScopeHeads([], { a: 0, v: 1, h: [] }).authState).toBe(
      "unauthenticated",
    );
    expect(readScopeHeads([], { a: 1, v: 1, h: [] }).authState).toBe(
      "authenticated",
    );
    expect(shouldSweepChunk("unknown")).toBe(false);
    expect(shouldSweepChunk("unauthenticated")).toBe(false);
    expect(shouldSweepChunk("authenticated")).toBe(true);

    const unauth = transitionScopeState(live, {
      type: "SCOPE_MISSING_IN_SWEEP",
      authState: "unauthenticated",
      now: 2000,
      denyTtlMs: 300_000,
    });
    expect(unauth.next).toBe(live);
    expect(unauth.effects).toEqual([]);

    const unknown = transitionScopeState(live, {
      type: "SCOPE_MISSING_IN_SWEEP",
      authState: "unknown",
      now: 2000,
      denyTtlMs: 300_000,
    });
    expect(unknown.next).toBe(live);
    expect(unknown.effects).toEqual([]);
  });

  test("local eviction clears cursor and re-entry backfills from 0", () => {
    const live: ScopeMachineEntry = {
      state: "live",
      cursor: 8,
      appliedPosition: 8,
      tombstoned: false,
      denyUntil: null,
    };
    const evicted = transitionScopeState(live, { type: "EVICT_LOCAL" });
    expect(evicted.next.state).toBe("evicted");
    expect(evicted.next.cursor).toBeNull();
    expect(evicted.next.tombstoned).toBe(false);
    expect(evicted.effects).toEqual([{ type: "EVICT_SCOPE_AND_DETAILS" }]);

    const resub = transitionScopeState(evicted.next, {
      type: "SUBSCRIBE",
      now: 3000,
    });
    expect(resub.next.state).toBe("resubscribing");
    expect(resub.next.cursor).toBeNull();

    const head = transitionScopeState(resub.next, {
      type: "HEAD_RECEIVED",
      authState: "authenticated",
      headPosition: 9,
    });
    expect(head.next.state).toBe("backfilling");
    expect(head.next.cursor).toBeNull();
    expect(head.effects).toEqual([{ type: "FETCH_RANGE", from: 0 }]);
  });

  test("RANGE_REFUSED requires active state and RANGE_APPLIED checks authorized", () => {
    const idleRefused = transitionScopeState(INITIAL_SCOPE_ENTRY, {
      type: "RANGE_REFUSED",
      now: 1000,
      denyTtlMs: 300_000,
    });
    expect(idleRefused.next).toBe(INITIAL_SCOPE_ENTRY);
    expect(idleRefused.effects).toEqual([]);

    const backfilling: ScopeMachineEntry = {
      state: "backfilling",
      cursor: null,
      appliedPosition: 0,
      tombstoned: false,
      denyUntil: null,
    };
    const unauthRange = transitionScopeState(backfilling, {
      type: "RANGE_APPLIED",
      authorized: false,
      appliedPosition: 0,
      headPosition: 5,
      now: 2000,
      denyTtlMs: 300_000,
    });
    expect(unauthRange.next.state).toBe("revoked");
    expect(unauthRange.next.tombstoned).toBe(true);
    expect(unauthRange.effects).toEqual([
      { type: "PURGE_SCOPE_AND_DETAILS", ignorePins: true },
      { type: "PLANT_TOMBSTONE" },
      { type: "REPLICATE_REVOCATION" },
    ]);
  });

  test("revocation purges rows, plants tombstone, vetoes late commits, and CLEAR_DENIAL resets", () => {
    const live: ScopeMachineEntry = {
      state: "live",
      cursor: 4,
      appliedPosition: 4,
      tombstoned: false,
      denyUntil: null,
    };
    const revoked = transitionScopeState(live, {
      type: "SCOPE_MISSING_IN_SWEEP",
      authState: "authenticated",
      now: 5000,
      denyTtlMs: 300_000,
    });
    expect(revoked.next.state).toBe("revoked");
    expect(revoked.next.tombstoned).toBe(true);

    const lateCommit = transitionScopeState(revoked.next, {
      type: "LATE_COMMIT",
    });
    expect(lateCommit.next).toBe(revoked.next);
    expect(lateCommit.effects).toEqual([{ type: "VETO_COMMIT" }]);

    const cleared = transitionScopeState(revoked.next, {
      type: "CLEAR_DENIAL",
    });
    expect(cleared.next.state).toBe("not_subscribed");
    expect(cleared.next.tombstoned).toBe(false);
    expect(cleared.next.denyUntil).toBeNull();
    expect(cleared.effects).toEqual([{ type: "CLEAR_TOMBSTONE" }]);
  });

  test("legacy team cursor is deleted and reset rather than converted", () => {
    const legacy = transitionScopeState(INITIAL_SCOPE_ENTRY, {
      type: "LEGACY_TEAM_CURSOR_FOUND",
      legacyKey: "synclog:v1:team:t1",
    });
    expect(legacy.next.cursor).toBeNull();
    expect(legacy.effects).toEqual([
      { type: "DELETE_LEGACY_TEAM_CURSOR", legacyKey: "synclog:v1:team:t1" },
    ]);
  });
});
