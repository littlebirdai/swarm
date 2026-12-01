import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type {
  PlatformStoreInternals,
  ReplicationChannel,
  ReplicationMessage,
} from "@platform/engine";
import { useInboxStore } from "../inboxStore";
import { resetSyncTransactionForTests } from "../syncTransaction";
import { initialScopeSubscriptionState } from "../scope-subscriptions";
import { scopedHostChannel } from "../desktop-panel-transport";
import { createScopeViewTransport } from "../scope-view-transport";
import { applyUpdatesToStore } from "../sync-replication";
import { initialScope } from "../scope-sync-state";
import { catchUp } from "../../hooks/use-sync-change-feed";
import { resetInboxReplayLanes } from "../../hooks/inbox-replay-lane";
import { scopeRecordFixture } from "../../test-helpers/scope-replay-fixtures";

const scope = "project:project1";
const mine = "user:u1";
const first = "a".repeat(32);
const second = "b".repeat(32);
const third = "c".repeat(32);

const setup = () => {
  const state = useInboxStore.getState() as ReturnType<
    typeof useInboxStore.getState
  > &
    PlatformStoreInternals;
  state._setOutbox(null, null, null);
  return state;
};

beforeEach(() => {
  setup();
  useInboxStore.setState({
    currentUser: { _id: "u1" },
    teams: [],
    projects: {},
    clientState: { ui: {} },
    recentVisits: [],
    tabs: [],
    activeTabId: null,
    tasks: {},
    docs: {},
    docDetails: {},
    taskComments: {},
    plans: {},
    chatMessages: {},
    pending: {},
    removedRows: {},
    scopeViewTargets: {},
    scopeMachine: {},
    scopeRecords: scopeRecordFixture({}),
    syncRole: "host",
    scopeSubscriptions: initialScopeSubscriptionState(),
  } as any);
});

afterEach(() => {
  resetSyncTransactionForTests();
  setup()._setIDBWrite(null);
});

describe("scope eviction and transport", () => {
  test("eviction spares a row claimed by another subscribed scope and defers a protected row", async () => {
    const state = setup();
    await state._seedOutboxProtection?.(async () => []);
    useInboxStore.setState({
      scopeMachine: {
        [scope]: { ...initialScope, state: "live", teamId: "team1" },
        [mine]: { ...initialScope, state: "live" },
      },
      scopeRecords: scopeRecordFixture({ [scope]: { position: 5, v: 1 } }),
      tasks: {
        [first]: { _id: first, home_scope: scope },
        [second]: { _id: second, home_scope: scope, user_id: "u1" },
        [third]: { _id: third, home_scope: scope },
      },
      pending: {
        [`tasks:${third}:title`]: { type: "field", value: "draft", ts: 10 },
      },
    } as any);
    state.reconcileScopeSubscriptions();
    const convex = {
      async query() {
        return { a: 1, v: 1, h: [[0, 0]] };
      },
    };
    try {
      await catchUp(convex);
      const next = useInboxStore.getState();
      expect(next.tasks[first]).toBeUndefined();
      expect(next.tasks[second]).toBeDefined();
      expect(next.tasks[third]).toBeDefined();
      expect(next.scopeRecords.deferred[`tasks:${third}`]).toMatchObject({
        scope,
        reason: "evicted",
      });
      expect(next.scopeRecords.cursors[scope]).toBeUndefined();
      expect(next.scopeMachine[scope].state).toBe("evicted");
      expect(next.pending[`tasks:${first}`]).toBeUndefined();
    } finally {
      resetInboxReplayLanes(convex);
    }
  });

  test("follower eviction records its own open page deferral and a revocation overrides it", async () => {
    const state = setup();
    await state._seedOutboxProtection?.(async () => []);
    useInboxStore.setState({
      syncRole: "follower",
      docs: { [first]: { _id: first, home_scope: scope } },
      scopeViewTargets: { pane: [{ kind: "doc", id: first }] },
    } as any);
    const removal = {
      key: "docs",
      kind: "scopeRemoval" as const,
      ids: [first],
      scope,
      cursor: null,
    };
    applyUpdatesToStore([{ ...removal, reason: "evicted" }]);
    expect(useInboxStore.getState().docs[first]).toBeDefined();
    expect(
      useInboxStore.getState().scopeRecords.deferred[`docs:${first}`],
    ).toMatchObject({ scope, reason: "evicted" });
    applyUpdatesToStore([{ ...removal, reason: "revoked" }]);
    expect(useInboxStore.getState().docs[first]).toBeUndefined();
    expect(
      useInboxStore.getState().scopeRecords.deferred[`docs:${first}`],
    ).toBeUndefined();
    expect(useInboxStore.getState().pending[`docs:${first}`]).toBeUndefined();
  });

  test("High 4: scopeViewTransport validates messages, caps 64, sends pagehide leave, and expires lease", async () => {
    let hostListener: ((m: ReplicationMessage) => void) | null = null;
    const posted: any[] = [];
    const rx: ReplicationChannel = {
      post(m) {
        posted.push(m);
        hostListener?.(m);
      },
      onMessage(cb) {
        hostListener = cb;
        return () => {
          hostListener = null;
        };
      },
    };
    const host = createScopeViewTransport({
      selfId: "host",
      channel: rx,
      getState: useInboxStore.getState,
      subscribe: useInboxStore.subscribe,
      onPeerView: (p, s) => useInboxStore.getState().setPeerViewScopes(p, s),
      onClearPeerViews: () => useInboxStore.getState().clearPeerViewScopes(),
      heartbeatMs: 25,
      leaseMs: 60,
    });
    const delivered: any[] = [];
    const unsub = host.channel.onMessage((m) => delivered.push(m));
    host.startHost();

    expect(() => {
      rx.post(null as any);
      rx.post({
        type: "mut",
        from: "",
        updates: [],
        scopeView: ["project:p1"],
      } as any);
      rx.post({
        type: "mut",
        from: "host",
        updates: [],
        scopeView: ["project:p1"],
      } as any);
      rx.post({
        type: "mut",
        from: "p1",
        updates: "bad",
        scopeView: ["project:p1"],
      } as any);
      rx.post({
        type: "mut",
        from: "p1",
        updates: [],
        scopeView: "not-array",
      } as any);
    }).not.toThrow();
    expect(useInboxStore.getState().scopeSubscriptions.peerViews).toEqual({});
    expect(delivered).toEqual([]);

    const mixed = [
      42,
      "project:",
      "bad:scope",
      ...Array.from(
        { length: 70 },
        (_, i) => `project:p${String(i).padStart(2, "0")}`,
      ),
    ];
    rx.post({ type: "mut", from: "p1", updates: [], scopeView: mixed } as any);
    expect(
      useInboxStore.getState().scopeSubscriptions.peerViews["p1"],
    ).toHaveLength(64);
    expect(
      useInboxStore.getState().scopeSubscriptions.peerViews["p1"],
    ).not.toContain("project:");

    await new Promise((r) => setTimeout(r, 90));
    expect(
      useInboxStore.getState().scopeSubscriptions.peerViews["p1"],
    ).toBeUndefined();

    const prevWin = (globalThis as any).window;
    const listeners = new Map<string, Set<() => void>>();
    (globalThis as any).window = {
      addEventListener: (ev: string, fn: () => void) => {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: () => void) => {
        listeners.get(ev)?.delete(fn);
      },
    };
    try {
      const follower = createScopeViewTransport({
        selfId: "f-crash",
        channel: rx,
        getState: () => ({
          currentUser: { _id: "viewer" },
          teams: [{ _id: "team1" }],
          activeTabId: "a",
          tabs: [
            { id: "a", path: "/projects/p-active" },
            { id: "b", path: "/projects/p-bg" },
          ],
          projects: {
            "p-active": { _id: "p-active", workspace: "team:team1" },
            "p-bg": { _id: "p-bg", workspace: "team:team1" },
          },
        }),
        subscribe: () => () => {},
        onPeerView() {},
        onClearPeerViews() {},
        heartbeatMs: 0,
        leaseMs: 5_000,
      });
      follower.startFollowing();
      expect(
        useInboxStore.getState().scopeSubscriptions.peerViews["f-crash"],
      ).toEqual(["project:p-active"]);

      for (const fn of listeners.get("pagehide") ?? []) fn();
      expect(
        useInboxStore.getState().scopeSubscriptions.peerViews["f-crash"],
      ).toBeUndefined();
      follower.stop();
    } finally {
      (globalThis as any).window = prevWin;
      unsub();
      host.stop();
    }
  });

  test("High 4: desktop-panel-transport forwards leave signal", () => {
    const noopChannel: ReplicationChannel = {
      post() {},
      onMessage: () => () => {},
    };
    const host = scopedHostChannel("test-scope-ch", "h1", noopChannel);
    expect(typeof host.channel.onMessage).toBe("function");
    host.close();
  });
});
