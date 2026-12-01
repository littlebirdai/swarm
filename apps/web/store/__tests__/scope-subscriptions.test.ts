import { describe, expect, test } from "bun:test";
import {
  SCOPE_FOLLOW_WINDOW_MS,
  SCOPE_HEADS_CHUNK_SIZE,
  SCOPE_SUBSCRIPTION_BUDGET,
  SCOPE_VIEW_GRACE_MS,
  extractScopeCandidates,
  extractViewScopes,
  initialScopeSubscriptionState,
  reconcileScopeSubscriptions,
} from "../scope-subscriptions";

const cid = (label: string) =>
  label
    .replace(/[^a-z0-9]/gi, "")
    .toLowerCase()
    .padEnd(32, "0");

describe("scope-subscriptions pure core", () => {
  test("extracts pinned, membership, follows, and view while skipping personal and unresolved projects", () => {
    const now = 20 * 24 * 60 * 60 * 1000;
    const candidates = extractScopeCandidates(
      {
        currentUser: { _id: "u1" },
        teams: [
          { _id: "t1", features: { chat: true } },
          { _id: "team-stub-1" },
        ],
        viewerRoles: {
          r1: {
            _id: "r1",
            host_user_id: "u1",
            status: "active",
            scope: { project_ids: ["p-role", "p-missing"] },
          },
          rRetired: {
            _id: "rRetired",
            host_user_id: "u1",
            status: "retired",
            scope: { project_ids: ["p-retired"] },
          },
          rOther: {
            _id: "rOther",
            host_user_id: "u2",
            status: "active",
            scope: { project_ids: ["p-other"] },
          },
        },
        projects: {
          "p-task-view": { _id: "p-task-view", workspace: "team:t1" },
          "p-owned": { _id: "p-owned", user_id: "u1", workspace: "team:t1" },
          "p-personal": {
            _id: "p-personal",
            user_id: "u1",
            workspace: "user:u1",
          },
          "p-role": {
            _id: "p-role",
            user_id: "u2",
            short_id: "pj-role",
            workspace: "team:t1",
          },
          "p-retired": {
            _id: "p-retired",
            user_id: "u2",
            workspace: "team:t1",
          },
          "p-star": {
            _id: "p-star",
            user_id: "u2",
            short_id: "pj-star",
            workspace: "team:t1",
          },
          "p-recent": {
            _id: "p-recent",
            user_id: "u2",
            short_id: "pj-rec",
            workspace: "team:t1",
          },
          "p-old": {
            _id: "p-old",
            user_id: "u2",
            short_id: "pj-old",
            workspace: "team:t1",
          },
          "p-view": { _id: "p-view", user_id: "u2", workspace: "team:t1" },
          "p-peer": { _id: "p-peer", user_id: "u2", workspace: "team:t1" },
        },
        chatChannels: {
          "ch-open": { _id: "ch-open" },
          "ch-muted": { _id: "ch-muted" },
          "ch-muted-open": { _id: "ch-muted-open" },
          "ch-archived": { _id: "ch-archived", archived_at: 100 },
          "ch-unjoined": { _id: "ch-unjoined" },
          "chatstub-1": { _id: "chatstub-1" },
        },
        chatReads: {
          rd1: {
            channel_id: "ch-open",
            notify_level: "mentions",
            updated_at: 10,
          },
          rd2: { channel_id: "ch-muted", notify_level: "none", updated_at: 10 },
          rd3: {
            channel_id: "ch-muted-open",
            notify_level: "none",
            updated_at: 10,
          },
          rd4: {
            channel_id: "ch-archived",
            notify_level: "all",
            updated_at: 10,
          },
        },
        chatRail: [
          { channel_id: "ch-rail", joined: true, notify_level: "all" },
          { channel_id: "ch-unjoined", joined: false, notify_level: "all" },
        ],
        clientState: {
          ui: {
            sidebar_pins: [
              { kind: "project", id: "pj-star" },
              { kind: "project", id: "p-personal" },
              { kind: "project", id: "p-unknown" },
            ],
          },
        },
        recentVisits: [
          {
            kind: "page",
            key: "page:/projects/pj-rec",
            path: "/projects/pj-rec",
            ts: now - SCOPE_FOLLOW_WINDOW_MS,
          },
          {
            kind: "page",
            key: "page:/projects/pj-old",
            path: "/projects/pj-old",
            ts: now - SCOPE_FOLLOW_WINDOW_MS - 1,
          },
        ],
        activeTabId: "tab1",
        tabs: [
          {
            id: "tab1",
            path: "/projects/p-view",
            layout: {
              type: "split",
              children: [
                { type: "leaf", id: "l1", path: "/projects/p-view" },
                { type: "leaf", id: "l2", path: "/chat/ch-muted-open" },
                { type: "leaf", id: "l3", path: "/tasks/ct-9" },
                { type: "leaf", id: "l4", path: "/projects/%E0%A4%A" },
                { type: "leaf", id: "l5", path: "/projects/does-not-exist" },
              ],
            },
          },
        ],
        tasks: {
          [cid("task1")]: {
            _id: cid("task1"),
            short_id: "ct-9",
            home_scope: "project:p-task-view",
            workspace: "team:t1",
          },
        },
        scopeSubscriptions: {
          peerViews: {
            follower1: ["project:p-peer", "unknown:ignored"],
          },
        },
      },
      now,
    );

    expect(candidates.pinned.sort()).toEqual(["dir:t1", "user:u1"]);
    expect(candidates.membership.sort()).toEqual([
      "channel:ch-open",
      "channel:ch-rail",
      "project:p-owned",
      "project:p-role",
    ]);
    expect(candidates.follows).toEqual([
      { scope: "project:p-star", at: undefined },
      { scope: "project:p-recent", at: now - SCOPE_FOLLOW_WINDOW_MS },
    ]);
    expect(candidates.view.sort()).toEqual([
      "project:p-peer",
      "project:p-task-view",
      "project:p-view",
    ]);
  });

  test("enforces 64-scope budget, keeps user first over 64 pins, and puts current view ahead of lastUsedAt", () => {
    let state = initialScopeSubscriptionState();
    const pinned = [
      "user:u1",
      ...Array.from({ length: 69 }, (_, i) => `dir:t${i}`),
    ];
    const overPinned = reconcileScopeSubscriptions(
      state,
      { principalId: "u1", pinned, membership: [], follows: [], view: [] },
      1000,
    );
    expect(overPinned.activeScopes).toHaveLength(SCOPE_SUBSCRIPTION_BUDGET);
    expect(overPinned.activeScopes[0]).toBe("user:u1");

    state = initialScopeSubscriptionState();
    const membership = Array.from({ length: 62 }, (_, i) => `project:p${i}`);
    const follows = Array.from({ length: 62 }, (_, i) => ({
      scope: `project:p${i}`,
      at: i === 1 ? 1100 : 1200,
    }));
    const first = reconcileScopeSubscriptions(
      state,
      {
        principalId: "u1",
        pinned: ["user:u1", "dir:t1"],
        membership,
        follows,
        view: [],
      },
      1500,
    );
    state = first.state;

    const clampedFuture = reconcileScopeSubscriptions(
      initialScopeSubscriptionState(),
      {
        principalId: "u1",
        pinned: ["user:u1"],
        membership: ["project:pfuture"],
        follows: [{ scope: "project:pfuture", at: 99_999_999 }],
        view: [],
      },
      1500,
    );
    expect(clampedFuture.state.active["project:pfuture"].lastUsedAt).toBe(1500);

    const idleRepeat = reconcileScopeSubscriptions(
      state,
      {
        principalId: "u1",
        pinned: ["user:u1", "dir:t1"],
        membership,
        follows,
        view: [],
      },
      1600,
    );
    expect(idleRepeat.state).toBe(state);
    expect(idleRepeat.state.active).toBe(state.active);

    const second = reconcileScopeSubscriptions(
      state,
      {
        principalId: "u1",
        pinned: ["user:u1", "dir:t1"],
        membership,
        follows,
        view: ["project:p-view-now"],
      },
      1700,
    );
    expect(second.activeScopes).toHaveLength(SCOPE_SUBSCRIPTION_BUDGET);
    expect(second.activeScopes).toContain("user:u1");
    expect(second.activeScopes).toContain("dir:t1");
    expect(second.activeScopes).toContain("project:p-view-now");
    expect(second.evictedScopes).toEqual(["project:p1"]);

    const third = reconcileScopeSubscriptions(
      second.state,
      {
        principalId: "u1",
        pinned: ["user:u1", "dir:t1"],
        membership,
        follows: membership
          .filter((s) => s !== "project:p2")
          .map((scope) => ({ scope, at: 1800 })),
        view: ["project:p-view-2"],
      },
      1800,
    );
    expect(third.activeScopes).toContain("project:p-view-2");
    expect(third.activeScopes).not.toContain("project:p2");
  });

  test("starts 60 s grace on leaving view, clears on return, then expires", () => {
    let state = initialScopeSubscriptionState();
    const t0 = 10_000;
    const opened = reconcileScopeSubscriptions(
      state,
      {
        principalId: "u1",
        pinned: ["user:u1"],
        membership: [],
        follows: [],
        view: ["project:p-view"],
      },
      t0,
    );
    state = opened.state;
    expect(opened.activeScopes).toContain("project:p-view");
    expect(opened.nextGraceExpiryAt).toBeNull();
    expect(state.graceDeadlines).toEqual({});

    const stayedAt90s = t0 + 90_000;
    const left = reconcileScopeSubscriptions(
      state,
      {
        principalId: "u1",
        pinned: ["user:u1"],
        membership: [],
        follows: [],
        view: [],
      },
      stayedAt90s,
    );
    state = left.state;
    expect(left.activeScopes).toContain("project:p-view");
    expect(left.nextGraceExpiryAt).toBe(stayedAt90s + SCOPE_VIEW_GRACE_MS);

    const beforeExpiry = reconcileScopeSubscriptions(
      state,
      {
        principalId: "u1",
        pinned: ["user:u1"],
        membership: [],
        follows: [],
        view: [],
      },
      stayedAt90s + SCOPE_VIEW_GRACE_MS - 1,
    );
    state = beforeExpiry.state;
    expect(beforeExpiry.activeScopes).toContain("project:p-view");
    expect(beforeExpiry.expiredGraceScopes).toEqual([]);

    const returned = reconcileScopeSubscriptions(
      state,
      {
        principalId: "u1",
        pinned: ["user:u1"],
        membership: [],
        follows: [],
        view: ["project:p-view"],
      },
      stayedAt90s + SCOPE_VIEW_GRACE_MS - 1,
    );
    state = returned.state;
    expect(returned.nextGraceExpiryAt).toBeNull();
    expect(state.graceDeadlines).toEqual({});

    const leftAgainAt = stayedAt90s + 120_000;
    const leftAgain = reconcileScopeSubscriptions(
      state,
      {
        principalId: "u1",
        pinned: ["user:u1"],
        membership: [],
        follows: [],
        view: [],
      },
      leftAgainAt,
    );
    expect(leftAgain.nextGraceExpiryAt).toBe(leftAgainAt + SCOPE_VIEW_GRACE_MS);

    const atExpiry = reconcileScopeSubscriptions(
      leftAgain.state,
      {
        principalId: "u1",
        pinned: ["user:u1"],
        membership: [],
        follows: [],
        view: [],
      },
      leftAgainAt + SCOPE_VIEW_GRACE_MS,
    );
    expect(atExpiry.activeScopes).toEqual(["user:u1"]);
    expect(atExpiry.expiredGraceScopes).toEqual(["project:p-view"]);
    expect(atExpiry.removedScopes).toEqual(["project:p-view"]);
    expect(atExpiry.nextGraceExpiryAt).toBeNull();
  });

  test("preserves chunk assignments across additions, removals, and denied scopes", () => {
    let state = initialScopeSubscriptionState();
    const initialMembership = Array.from(
      { length: 20 },
      (_, i) => `project:p${String(i).padStart(2, "0")}`,
    );
    const r1 = reconcileScopeSubscriptions(
      state,
      {
        principalId: "u1",
        pinned: ["user:u1"],
        membership: initialMembership,
        follows: [],
        view: [],
      },
      1000,
    );
    state = r1.state;
    expect(state.chunks[0]).toHaveLength(SCOPE_HEADS_CHUNK_SIZE);
    expect(state.chunks[1]).toHaveLength(5);

    const prevChunk0 = state.chunks[0];
    const r2 = reconcileScopeSubscriptions(
      state,
      {
        principalId: "u1",
        pinned: ["user:u1"],
        membership: [...initialMembership, "project:p-added"],
        follows: [],
        view: [],
      },
      2000,
    );
    state = r2.state;
    expect(state.chunks[0]).toBe(prevChunk0);
    expect(state.chunks[1]).toContain("project:p-added");

    const withoutP00 = initialMembership.filter((s) => s !== "project:p00");
    const r3 = reconcileScopeSubscriptions(
      state,
      {
        principalId: "u1",
        pinned: ["user:u1"],
        membership: [...withoutP00, "project:p-added"],
        follows: [],
        view: [],
      },
      3000,
    );
    expect(r3.state.chunks[0]).toHaveLength(15);
    expect(r3.state.chunks[0]).not.toContain("project:p00");
  });
});

test("a routed project without a workspace grants no project subscription", () => {
  const candidates = extractScopeCandidates(
    {
      currentUser: { _id: "viewer" },
      teams: [{ _id: "team" }],
      projects: {
        routed: {
          _id: "routed",
          team_id: "team",
          starred: true,
          user_id: "viewer",
        },
      },
    },
    Date.now(),
    { activePaths: ["/projects/routed"] },
  );
  expect(candidates.pinned).not.toContain("project:routed");
  expect(candidates.view).not.toContain("project:routed");
});

test("views select only readable channels, project and directory teams, and the viewer's user scope", () => {
  const room = cid("room");
  const community = cid("community");
  const other = cid("other");
  const state = {
    currentUser: { _id: "u1" },
    teams: [{ _id: "team", features: { chat: true } }],
    chatChannels: {
      [room]: { workspace: `restricted:team:${room}` },
      [community]: { kind: "community", workspace: "public" },
      [other]: { workspace: "team:other" },
      slug: { workspace: "team:team" },
    },
    projects: {
      good: { _id: "good", workspace: "team:team" },
      bad: { _id: "bad", workspace: "team:other" },
    },
    tasks: {
      team: { _id: "team", home_scope: "dir:team" },
      other: { _id: "other", home_scope: "dir:other" },
      mine: { _id: "mine", home_scope: "user:u1" },
      theirs: { _id: "theirs", home_scope: "user:u2" },
    },
  };
  const paths = [
    `/chat/${room}`,
    `/chat/${community}`,
    `/chat/${other}`,
    "/chat/slug",
    `/chat/${cid("missing")}`,
    "/projects/good",
    "/projects/bad",
    "/tasks/team",
    "/tasks/other",
    "/tasks/mine",
    "/tasks/theirs",
  ];
  expect(extractViewScopes(state, paths)).toEqual([
    `channel:${room}`,
    `channel:${community}`,
    "project:good",
    "dir:team",
    "user:u1",
  ]);
  expect(extractViewScopes({ ...state, currentUser: null }, paths)).toEqual([]);
});

test("view scopes and channel workspaces reject trailing segments", () => {
  const room = cid("room");
  const teamRoom = cid("teamroom");
  const restricted = cid("restricted");
  const state = {
    currentUser: { _id: "viewer" },
    teams: [{ _id: "team", features: { chat: true } }, { _id: "team:extra" }],
    tasks: {
      dir: { _id: "dir", home_scope: "dir:team:extra" },
      project: { _id: "project", home_scope: "project:good:extra" },
      channel: { _id: "channel", home_scope: `channel:${room}:extra` },
    },
    projects: {
      good: { _id: "good", workspace: "team:team" },
      malformed: { _id: "malformed", workspace: "team:team:extra" },
    },
    chatChannels: {
      [room]: { workspace: "team:team" },
      [teamRoom]: { workspace: "team:team:extra" },
      [restricted]: { workspace: `restricted:team:${restricted}:extra` },
    },
  };

  expect(
    extractViewScopes(state, [
      "/tasks/dir",
      "/tasks/project",
      "/tasks/channel",
      "/projects/malformed",
      `/chat/${teamRoom}`,
      `/chat/${restricted}`,
    ]),
  ).toEqual([]);
});
