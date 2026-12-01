import { expect, test } from "bun:test";
import {
  initialScope,
  transitionScope,
  type ScopeEntry,
  type ScopeEvent,
} from "./scope-sync-state";
import { createScopeLogFreshness } from "./scope-log-freshness";

const now = 1_000_000;
const attempt = "1.1";
const head = (
  position: number,
  floor: number,
  cursor: number | null,
  v = 1,
): ScopeEvent => ({
  type: "HEAD",
  position,
  floor,
  cursor,
  v,
  attempt: "1.2",
});
const entry = (
  state: ScopeEntry["state"],
  extra: Partial<ScopeEntry> = {},
): ScopeEntry => ({
  ...initialScope,
  state,
  attempt,
  ...extra,
});
const backfill = entry("backfilling", {
  latestHead: 8,
  request: { kind: "range", from: 4 },
});
const refilling = entry("refilling", {
  request: { kind: "page", after: null },
});
const settling = entry("settling", {
  anchor: 3,
  request: { kind: "settle", anchor: 3, from: 3 },
});
const revoked = entry("revoked", {
  tombstoned: true,
  denyUntil: now + 300_000,
  teamId: "team",
});

const cases: [string, ScopeEntry, ScopeEvent, Partial<ScopeEntry>][] = [
  [
    "subscribe records the candidate team",
    initialScope,
    { type: "SUBSCRIBE", now, teamId: "team" },
    { state: "subscribing", teamId: "team" },
  ],
  [
    "a version switch restarts a refill",
    refilling,
    head(8, 0, 4, 2),
    { state: "refilling", attempt: "1.2", v: 2 },
  ],
  [
    "a new head keeps a refill running",
    refilling,
    head(8, 1, null),
    { state: "refilling", attempt, latestHead: 8, latestFloor: 1 },
  ],
  [
    "a new head keeps a settle running",
    settling,
    head(8, 1, null),
    { state: "settling", attempt, latestHead: 8 },
  ],
  [
    "cold above zero requests a snapshot",
    entry("subscribing"),
    head(8, 0, null),
    { state: "refilling", request: { kind: "page", after: null } },
  ],
  [
    "cold at zero becomes live",
    entry("subscribing"),
    head(0, 0, null),
    { state: "live" },
  ],
  [
    "subscribe below the floor restarts",
    entry("subscribing"),
    head(8, 6, 4),
    { state: "refilling" },
  ],
  [
    "subscribe with a valid cursor reads a delta",
    entry("subscribing"),
    head(8, 1, 4),
    { state: "backfilling", request: { kind: "range", from: 4 } },
  ],
  [
    "subscribe at the head becomes live",
    entry("subscribing"),
    head(8, 1, 8),
    { state: "live" },
  ],
  [
    "a floor crossing restarts live",
    entry("live"),
    head(8, 6, 4),
    { state: "refilling" },
  ],
  [
    "a live head opens a range",
    entry("live"),
    head(8, 1, 4),
    { state: "backfilling" },
  ],
  [
    "a live scope at the head stays live",
    entry("live"),
    head(8, 1, 8),
    { state: "live" },
  ],
  [
    "a floor crossing restarts backfill",
    backfill,
    head(8, 5, 4),
    { state: "refilling" },
  ],
  [
    "a new head keeps the same in-flight range",
    backfill,
    head(9, 0, 4),
    { state: "backfilling", attempt, request: backfill.request },
  ],
  [
    "a head does not close the breaker",
    entry("breaker"),
    head(8, 6, 4, 2),
    { state: "breaker", latestHead: 8, v: 2 },
  ],
  [
    "commit changes the request after progress",
    backfill,
    { type: "COMMITTED", attempt, position: 6, hasMore: true },
    { state: "backfilling", request: { kind: "range", from: 6 } },
  ],
  [
    "commit catches up to the latest head",
    backfill,
    { type: "COMMITTED", attempt, position: 8, hasMore: false },
    { state: "live", request: null },
  ],
  [
    "range resync restarts",
    backfill,
    { type: "RESTART", attempt, nextAttempt: "1.2", v: 1 },
    { state: "refilling", attempt: "1.2" },
  ],
  [
    "revoked range stops the request",
    backfill,
    { type: "MISSING_IN_SWEEP", now },
    { state: "revoked", request: null, tombstoned: true },
  ],
  [
    "snapshot continuation keeps the first anchor",
    refilling,
    {
      type: "PAGE",
      attempt,
      anchor: 4,
      windowFloor: 2,
      next: { t: 1, c: null, s: [], n: 0, w: 2 },
    },
    { state: "refilling", anchor: 4, windowFloor: 2 },
  ],
  [
    "snapshot completion starts settle at the anchor",
    refilling,
    { type: "PAGE", attempt, anchor: 4, windowFloor: 2, next: null },
    { state: "settling", request: { kind: "settle", anchor: 4, from: 4 } },
  ],
  [
    "restart adopts the snapshot version",
    refilling,
    { type: "RESTART", attempt, nextAttempt: "1.2", v: 2 },
    { state: "refilling", attempt: "1.2", v: 2, anchor: null },
  ],
  [
    "revoked snapshot stops the attempt",
    refilling,
    { type: "MISSING_IN_SWEEP", now },
    { state: "revoked", attempt: null },
  ],
  [
    "settle continuation moves only its request",
    settling,
    { type: "SETTLE_MORE", attempt, nextFrom: 5 },
    { state: "settling", request: { kind: "settle", anchor: 3, from: 5 } },
  ],
  [
    "settle behind the newest head starts range",
    { ...settling, latestHead: 8 },
    { type: "COMMITTED", attempt, position: 7, hasMore: false },
    { state: "backfilling", request: { kind: "range", from: 7 } },
  ],
  [
    "settle at the newest head becomes live",
    { ...settling, latestHead: 8 },
    { type: "COMMITTED", attempt, position: 8, hasMore: false },
    { state: "live" },
  ],
  [
    "settle resync discards its anchor",
    settling,
    { type: "RESTART", attempt, nextAttempt: "1.2", v: 1 },
    { state: "refilling", anchor: null },
  ],
  [
    "revoked settle drops its request",
    settling,
    { type: "MISSING_IN_SWEEP", now },
    { state: "revoked", request: null },
  ],
  [
    "auth denial parks a request without a failure",
    backfill,
    { type: "UNAUTHENTICATED", attempt, now },
    {
      state: "backfilling",
      request: backfill.request,
      fails: 0,
      authWait: true,
      authRetryAt: now,
    },
  ],
  [
    "failed attempt retries the same range",
    backfill,
    { type: "FAILED", attempt, now, random: 0.5 },
    {
      state: "backfilling",
      request: backfill.request,
      fails: 1,
      retryAt: now + 1000,
    },
  ],
  [
    "fifth failure opens the breaker",
    { ...backfill, fails: 4 },
    { type: "FAILED", attempt, now, random: 0.5 },
    { state: "breaker", attempt: null, retryAt: now + 300_000 },
  ],
  [
    "half-open below the floor uses a snapshot",
    entry("breaker", { latestFloor: 6 }),
    { type: "COOLDOWN_ELAPSED", attempt: "1.2", cursor: 4, now, edge: true },
    { state: "refilling", fails: 4 },
  ],
  [
    "half-open with a valid cursor uses a range",
    entry("breaker", { latestFloor: 2 }),
    { type: "COOLDOWN_ELAPSED", attempt: "1.2", cursor: 4, now, edge: true },
    { state: "backfilling", attempt: "1.2", fails: 4 },
  ],
  [
    "rotation invalidates a backfill attempt",
    backfill,
    { type: "SQLITE_ROTATED", attempt: "1.2" },
    { state: "refilling", attempt: "1.2" },
  ],
  [
    "a team removal keeps the team's identity",
    entry("live", { teamId: "team" }),
    { type: "SCOPE_REMOVED", now },
    { state: "revoked", teamId: "team", denyUntil: now + 300_000 },
  ],
  [
    "clear denial preserves the tombstone",
    revoked,
    { type: "CLEAR_DENIAL" },
    { state: "not_subscribed", tombstoned: true, denyUntil: null },
  ],
  [
    "eviction drops the attempt",
    backfill,
    { type: "EVICT" },
    { state: "evicted", attempt: null },
  ],
  [
    "an evicted candidate resubscribes",
    entry("evicted"),
    { type: "SUBSCRIBE", now, teamId: "team" },
    { state: "subscribing" },
  ],
  [
    "a denied candidate waits for expiry",
    revoked,
    { type: "SUBSCRIBE", now, teamId: "team" },
    { state: "revoked" },
  ],
  [
    "an expired denial resubscribes with a tombstone",
    revoked,
    { type: "SUBSCRIBE", now: now + 300_000, teamId: "team" },
    { state: "subscribing", tombstoned: true },
  ],
  [
    "only an authorized subscribed head clears a tombstone",
    { ...revoked, state: "subscribing" },
    head(4, 1, null),
    { state: "refilling", tombstoned: false, denyUntil: null },
  ],
  [
    "a late commit leaves a tombstone alone",
    revoked,
    { type: "COMMITTED", attempt, position: 8, hasMore: false },
    { state: "revoked", tombstoned: true },
  ],
  [
    "demotion discards the request",
    backfill,
    { type: "DEMOTED" },
    { state: "subscribing", attempt: null, request: null },
  ],
  [
    "promotion restarts through heads",
    settling,
    { type: "PROMOTED" },
    { state: "subscribing", attempt: null, request: null },
  ],
  [
    "hydrate restores a tombstone and its team",
    initialScope,
    {
      type: "HYDRATED_FROM_DISK",
      tombstone: { teamId: "team", denyUntil: now },
    },
    { state: "revoked", tombstoned: true, teamId: "team", denyUntil: now },
  ],
  [
    "hydrate does not restore the active attempt",
    backfill,
    { type: "HYDRATED_FROM_DISK" },
    { state: "not_subscribed", attempt: null, request: null },
  ],
  [
    "sign-out discards scope state",
    revoked,
    { type: "SIGN_OUT" },
    initialScope,
  ],
];

test.each(cases)("%s", (_title, previous, event, expected) => {
  expect(transitionScope(previous, event)).toMatchObject(expected);
});

test("a successful reply resets auth and failure counters", () => {
  const prior = {
    ...refilling,
    fails: 4,
    authFails: 3,
    authWait: true,
    authRetryAt: now + 4000,
  };
  expect(
    transitionScope(prior, {
      type: "PAGE",
      attempt,
      anchor: 1,
      windowFloor: null,
      next: null,
    }),
  ).toMatchObject({
    fails: 0,
    authFails: 0,
    authWait: false,
    authRetryAt: null,
  });
});

test("auth waits at most five backoffs before parking until an edge", () => {
  let state = backfill;
  for (const wait of [0, 1000, 2000, 4000, 8000, 16_000]) {
    state = transitionScope(state, { type: "UNAUTHENTICATED", attempt, now });
    expect(state.authRetryAt).toBe(now + wait);
    state = transitionScope(state, {
      type: "AUTH_RESTORED",
      now: now + wait,
      edge: false,
    });
    expect(state.authWait).toBe(false);
  }
  const parked = transitionScope(state, {
    type: "UNAUTHENTICATED",
    attempt,
    now,
  });
  expect(
    transitionScope(parked, {
      type: "AUTH_RESTORED",
      now: now + 100_000,
      edge: false,
    }),
  ).toBe(parked);
  expect(
    transitionScope(parked, { type: "AUTH_RESTORED", now, edge: true }),
  ).toMatchObject({ authFails: 0, authWait: false });
});

test("a fallen-out log write remains visible to older requests until account reset", () => {
  const ledger = createScopeLogFreshness(2);
  const start = ledger.sequence();
  ledger.record(["tasks:absent"], "1.1");
  ledger.record(["tasks:another"], "1.2");
  ledger.record(["tasks:another"], "1.2");
  expect(ledger.newer("tasks:absent", start, "1.1")).toBe(false);
  ledger.record(["tasks:third"], "1.2");
  expect(ledger.newer("tasks:absent", start, "1.1")).toBe(true);
  expect(ledger.newer("tasks:absent", ledger.sequence())).toBe(false);
  ledger.reset();
  expect(ledger.newer("tasks:absent", start)).toBe(false);
});

test("loading, failed and unauthenticated heads do not sweep state", () => {
  expect(transitionScope(backfill, { type: "HEADS_UNAUTHENTICATED" })).toBe(
    backfill,
  );
});

test("noticing a legacy team cursor does not reset the directory machine", () => {
  expect(transitionScope(backfill, { type: "LEGACY_TEAM_CURSOR_FOUND" })).toBe(
    backfill,
  );
});

test("unbacked delta failure refills with a new attempt", () => {
  expect(
    transitionScope(backfill, {
      type: "COMMIT_FAILED",
      reason: "delta_refused",
      attempt,
      nextAttempt: "1.2",
      now,
      random: 0.5,
    }),
  ).toMatchObject({
    state: "refilling",
    attempt: "1.2",
    request: { kind: "page", after: null },
  });
});

test("a late snapshot reply cannot change the new attempt", () => {
  expect(
    transitionScope(refilling, {
      type: "PAGE",
      attempt: "0.1",
      anchor: 2,
      windowFloor: 1,
      next: null,
    }),
  ).toBe(refilling);
});
