import { pending } from "../../test-helpers/testConvex";
import { issueFakeToken } from "../../store/__tests__/fixtures/fakeAuthToken";
import { expect, mock, test } from "bun:test";
import { api } from "@codecast/convex/convex/_generated/api";
import { ConvexProviderWithAuth, useConvex } from "convex/react";
import type { PlatformStoreInternals } from "@platform/engine";
import { initialScope } from "../../store/scope-sync-state";
import { getFunctionName } from "convex/server";
import { act } from "react";
import { mountWeb } from "../../test-helpers/mountWeb";
import { useInboxStore } from "../../store/inboxStore";
import { initialScopeSubscriptionState } from "../../store/scope-subscriptions";
import { resetInboxReplayLanes } from "../inbox-replay-lane";
import {
  scopeInputsSig,
  useScopeSubscriptions,
  useScopedSyncChangeFeed,
} from "../use-scope-subscriptions";
import { createCatchUpRunner } from "../use-sync-change-feed";

const cid = (s: string) =>
  s
    .replace(/[^a-z0-9]/gi, "")
    .toLowerCase()
    .padEnd(32, "0");
const flushMicrotasks = () =>
  act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });

function ScopeHookProbe() {
  const { activeScopes, chunks } = useScopeSubscriptions();
  return (
    <span data-count={activeScopes.length} data-chunks={chunks.length}>
      {activeScopes.join(",")}
    </span>
  );
}

function ScopedChangeFeedProbe() {
  useScopedSyncChangeFeed(createCatchUpRunner, resetInboxReplayLanes, {
    debounceMs: 1500,
    tickMs: 60_000,
  });
  return <span data-scoped-feed="1" />;
}

test("account switch reconciles before runAll, scopeInputsSig stays compact, and LRU uses visits", async () => {
  const projects: Record<string, any> = {};
  for (let i = 0; i < 65; i++) {
    projects[`p${i}`] = {
      _id: `p${i}`,
      workspace: "team:team1",
      starred: true,
    };
  }
  const dig = scopeInputsSig({
    currentUser: { _id: "viewer" },
    teams: [{ _id: "team1" }],
    projects,
    tabs: [
      { id: "tab1", path: "/tasks/ct-77" },
      { id: "bg", path: "/projects/p60" },
    ],
    activeTabId: "tab1",
    tasks: {
      [cid("t77")]: {
        _id: cid("t77"),
        short_id: "ct-77",
        home_scope: "project:p1",
      },
    },
  });
  expect(dig.length).toBeLessThan(64);

  const tEvict = cid("tlru00");
  const tKeep = cid("tlru01");
  const pins = Array.from({ length: 63 }, (_, i) => ({
    kind: "project",
    id: `p${String(i).padStart(2, "0")}`,
    label: `Project ${i}`,
  }));
  const projMap: Record<string, any> = {
    "p-extra": { _id: "p-extra", workspace: "team:team1" },
  };
  const syncMeta: Record<string, { cursor: number }> = {
    "synclog:v1:user:viewer": { cursor: 1 },
    "synclog:v1:user:viewer-2": { cursor: 1 },
    "synclog:v1:project:p-extra": { cursor: 1 },
  };
  for (const pin of pins) {
    projMap[pin.id] = { _id: pin.id, workspace: "team:team1" };
    syncMeta[`synclog:v1:project:${pin.id}`] = { cursor: 1 };
  }

  const { backend, clock, store } = await mountWeb(<ScopedChangeFeedProbe />, {
    clock: true,
    setup(backend, state) {
      useInboxStore.setState({
        syncRole: "host",
        clientStateInitialized: true,
        scopeSubscriptions: initialScopeSubscriptionState(),
        teams: [{ _id: "team1" }] as any,
        projects: projMap,
        syncMeta: syncMeta as any,
        clientState: { ui: { sidebar_pins: pins } } as any,
        tasks: {
          [tEvict]: { _id: tEvict, home_scope: "project:p00" },
          [tKeep]: { _id: tKeep, home_scope: "project:p01" },
        } as any,
      });
      state.syncTable("currentUser", { _id: "viewer" });
      backend.set(api.syncLog.getHeads, ({ scopes }) => ({
        a: 1 as const,
        v: 1,
        h: scopes.map((): [number, number] => [0, 0]),
      }));
      backend.set(api.syncLog.getRange, {
        actions: [],
        nextFrom: 1,
        hasMore: false,
      });
    },
  });

  await flushMicrotasks();
  await clock!.advance(500);
  await flushMicrotasks();
  expect(Object.keys(store.getState().scopeSubscriptions.active)).toHaveLength(
    64,
  );

  await act(async () => {
    const visits = Array.from({ length: 62 }, (_, idx) => {
      const i = idx + 1;
      return {
        kind: "view",
        key: `pj:p${String(i).padStart(2, "0")}`,
        ts: Date.now() - (62 - i),
      };
    });
    useInboxStore.setState({
      recentVisits: visits as any,
      activeTabId: "tab-new",
      tabs: [
        { id: "tab-new", path: "/projects/p-extra", title: "Extra" },
      ] as any,
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
  await clock!.advance(1);
  await flushMicrotasks();
  const active = store.getState().scopeSubscriptions.active;
  expect(Object.keys(active)).toHaveLength(64);
  expect(active["project:p-extra"]).toBeDefined();
  expect(active["project:p00"]).toBeUndefined();
  expect(store.getState().tasks[tKeep]).toBeDefined();

  const reqBeforeSwitch = backend.queryRequests.length;
  await act(async () => {
    useInboxStore.setState({ currentUser: { _id: "viewer-2" } as any });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
  await clock!.advance(1);
  await flushMicrotasks();
  const switchHeadCalls = backend.queryRequests
    .slice(reqBeforeSwitch)
    .filter(({ name }) => name === getFunctionName(api.syncLog.getHeads))
    .filter(({ args }) => Array.isArray((args as any).scopes));
  expect(switchHeadCalls.length).toBeGreaterThan(0);
  expect(
    switchHeadCalls.every((c) =>
      ((c.args as any).scopes as string[]).every((s) => s !== "user:viewer"),
    ),
  ).toBe(true);
});

test("whileWindowVisible pauses grace timer while hidden", async () => {
  const tView = cid("thiddenview");
  const tTeam = cid("tdirteam");
  const { backend, clock, store } = await mountWeb(<ScopeHookProbe />, {
    clock: true,
    setup(backend, state) {
      useInboxStore.setState({
        syncRole: "host",
        clientStateInitialized: true,
        scopeSubscriptions: initialScopeSubscriptionState(),
        teams: [{ _id: "team1" }] as any,
        projects: {
          "p-hid": { _id: "p-hid", workspace: "team:team1" },
          "p-auth": { _id: "p-auth", workspace: "team:team1" },
        } as any,
        activeTabId: "tab1",
        tabs: [
          { id: "tab1", path: "/projects/p-hid", title: "Hidden Proj" },
        ] as any,
        tasks: {
          [tView]: { _id: tView, home_scope: "project:p-hid" },
          [tTeam]: {
            _id: tTeam,
            workspace: "team:team1",
            home_scope: "dir:team1",
          },
        } as any,
        syncMeta: {
          "synclog:v1:dir:team1": { cursor: 1 },
          "synclog:v1:project:p-auth": { cursor: 1 },
        },
      });
      state.syncTable("currentUser", { _id: "viewer" });
      backend.set(api.syncLog.getHeads, ({ scopes }) => ({
        a: 1 as const,
        v: 1,
        h: scopes.map((): [number, number] => [1, 0]),
      }));
    },
  });

  await flushMicrotasks();
  await clock!.advance(1);
  await flushMicrotasks();

  const prevHiddenDesc = Object.getOwnPropertyDescriptor(document, "hidden");
  let hidden = false;
  Object.defineProperty(document, "hidden", {
    configurable: true,
    get: () => hidden,
  });
  try {
    await act(async () => {
      useInboxStore.setState({
        tabs: [{ id: "tab1", path: "/inbox", title: "Inbox" }] as any,
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    hidden = true;
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
    });
    await clock!.advance(65_000);
    expect(
      store.getState().scopeSubscriptions.active["project:p-hid"],
    ).toBeDefined();
    expect(store.getState().tasks[tView]).toBeDefined();

    hidden = false;
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      store.getState().scopeSubscriptions.active["project:p-hid"],
    ).toBeUndefined();
    expect(store.getState().tasks[tView]).toBeDefined();
  } finally {
    if (prevHiddenDesc) {
      Object.defineProperty(document, "hidden", prevHiddenDesc);
    } else {
      delete (document as any).hidden;
    }
  }
});

test("unpin removes a candidate and a hidden host reconciles follower views", async () => {
  const tOff = cid("tserverunconfirmed");
  let hidden = false;
  const { backend, clock, store } = await mountWeb(<ScopeHookProbe />, {
    clock: true,
    setup(backend, state) {
      useInboxStore.setState({
        syncRole: "host",
        clientStateInitialized: true,
        scopeSubscriptions: initialScopeSubscriptionState(),
        projects: {
          "p-off": {
            _id: "p-off",
            title: "Off Proj",
            status: "active",
            created_at: 1,
            updated_at: 1,
            workspace: "team:team1",
            starred: true,
          },
          "p-peer-hid": {
            _id: "p-peer-hid",
            title: "Peer Hid",
            status: "active",
            created_at: 1,
            updated_at: 1,
            workspace: "team:team1",
          },
        } as any,
        tasks: {
          [tOff]: { _id: tOff, home_scope: "project:p-off" },
        } as any,
      });
      state.syncTable("currentUser", { _id: "viewer" });
      state.syncTable("teams", [{ _id: "team1" }]);
      backend.set(api.syncLog.getHeads, ({ scopes }) => ({
        a: 1 as const,
        v: 1,
        h: scopes.map((): [number, number] => [1, 0]),
      }));
    },
  });

  const prevHiddenDesc = Object.getOwnPropertyDescriptor(document, "hidden");
  Object.defineProperty(document, "hidden", {
    configurable: true,
    get: () => hidden,
  });
  try {
    await flushMicrotasks();
    await clock!.advance(1);
    await flushMicrotasks();
    expect(
      store.getState().scopeSubscriptions.active["project:p-off"],
    ).toBeDefined();

    await act(async () => {
      useInboxStore.setState({
        projects: {
          "p-off": {
            _id: "p-off",
            title: "Off Proj",
            status: "active",
            created_at: 1,
            updated_at: 1,
            workspace: "team:team1",
          },
          "p-peer-hid": {
            _id: "p-peer-hid",
            title: "Peer Hid",
            status: "active",
            created_at: 1,
            updated_at: 1,
            workspace: "team:team1",
          },
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      store.getState().scopeSubscriptions.active["project:p-off"],
    ).toBeUndefined();
    expect(store.getState().tasks[tOff]).toBeDefined();

    hidden = true;
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      store.getState().setPeerViewScopes("peer-hid", ["project:p-peer-hid"]);
      await Promise.resolve();
      await Promise.resolve();
    });
    await clock!.advance(1);
    await flushMicrotasks();
    expect(
      store.getState().scopeSubscriptions.active["project:p-peer-hid"],
    ).toBeDefined();
  } finally {
    if (prevHiddenDesc) {
      Object.defineProperty(document, "hidden", prevHiddenDesc);
    } else {
      delete (document as any).hidden;
    }
  }
});

const prepareEdgeStore = (
  backend: ReturnType<
    typeof import("../../test-helpers/testConvex").testConvex
  >,
) => {
  backend.set(api.syncLog.getHeads, pending);
  useInboxStore.setState({ syncRole: "host", clientStateInitialized: true });
  useInboxStore.getState().syncTable("currentUser", { _id: "viewer" });
};

test.each(["visibilitychange", "online"])(
  "%s sends an edge and starts a catch-up",
  async (event) => {
    const run = Object.assign(
      mock(() => {}),
      {
        cancel: () => {},
        wakeEdge: mock(() => {}),
      },
    );
    const makeRunner = () => run;
    function Probe() {
      useScopedSyncChangeFeed(makeRunner, resetInboxReplayLanes, {
        debounceMs: 1500,
        tickMs: 60_000,
      });
      return null;
    }
    await mountWeb(<Probe />, { setup: prepareEdgeStore });
    run.mockClear();
    run.wakeEdge.mockClear();
    await act(async () => {
      if (event === "visibilitychange") {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          value: "visible",
        });
        document.dispatchEvent(new Event(event));
      } else window.dispatchEvent(new Event(event));
    });
    expect(run.wakeEdge).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
  },
);

const fetchViewerToken = async () => issueFakeToken("viewer");

test("losing server auth clears the runner authorization and signing in sends a new edge", async () => {
  const run = Object.assign(
    mock(() => {}),
    {
      cancel: () => {},
      setAuthenticated: mock((_authenticated: boolean) => {}),
      wakeEdge: mock(() => {}),
    },
  );
  const makeRunner = () => run;
  function Probe({ authenticated }: { authenticated: boolean }) {
    const client = useConvex();
    return (
      <ConvexProviderWithAuth
        client={client}
        useAuth={() => ({
          isAuthenticated: authenticated,
          isLoading: false,
          fetchAccessToken: fetchViewerToken,
        })}
      >
        <Feed />
      </ConvexProviderWithAuth>
    );
  }
  function Feed() {
    useScopedSyncChangeFeed(makeRunner, resetInboxReplayLanes, {
      debounceMs: 1500,
      tickMs: 60_000,
    });
    return null;
  }
  const { rerender } = await mountWeb(<Probe authenticated />, {
    setup: prepareEdgeStore,
  });
  run.setAuthenticated.mockClear();
  await rerender(<Probe authenticated={false} />);
  expect(run.setAuthenticated).toHaveBeenLastCalledWith(false);
  run.wakeEdge.mockClear();
  run.mockClear();
  await rerender(<Probe authenticated />);
  expect(run.setAuthenticated).toHaveBeenLastCalledWith(true);
  expect(run.wakeEdge).toHaveBeenCalledTimes(1);
  expect(run).toHaveBeenCalled();
});

test("the real catch-up runner wakes a parked scope only while authenticated", async () => {
  const scope = "user:viewer";
  const { backend, store } = await mountWeb(null, {
    setup(backend) {
      prepareEdgeStore(backend);
      backend.set(api.syncLog.getHeads, { a: 0, v: 1, h: [] });
    },
  });
  const settled = Promise.withResolvers<void>();
  const run = createCatchUpRunner(backend.client, {
    onSettled: settled.resolve,
    onError: settled.reject,
  });
  try {
    run([scope]);
    await settled.promise;
    const state = store.getState();
    const parked = {
      ...initialScope,
      state: "subscribing" as const,
      authWait: true,
      authFails: 5,
    };
    run.setAuthenticated(true);
    run.setAuthenticated(false);
    state.restoreScopeReplay(state.scopeRecords, { [scope]: parked });
    run.wakeEdge();
    expect(store.getState().scopeMachine[scope]?.authWait).toBe(true);

    run.setAuthenticated(true);
    run.wakeEdge();
    expect(store.getState().scopeMachine[scope]?.authWait).toBe(false);
  } finally {
    run.cancel();
  }
});

test("the host releases a deferred removal when outbox protection becomes ready", async () => {
  const scope = "user:viewer";
  const task = cid("delayed-removal");
  const key = `tasks:${task}`;
  const seed = Promise.withResolvers<[]>();
  let seeded: Promise<boolean> | undefined;
  const { store } = await mountWeb(<ScopedChangeFeedProbe />, {
    setup(backend, state) {
      prepareEdgeStore(backend);
      state.syncTable("tasks", [
        { _id: task, short_id: "ct-1", user_id: "viewer" },
      ]);
      state.restoreScopeReplay(
        {
          cursors: {},
          deferred: {
            [key]: { scope, collection: "tasks", id: task, reason: "pruned" },
          },
        },
        { [scope]: { ...initialScope, state: "subscribing" } },
      );
      seeded = (
        state as unknown as PlatformStoreInternals
      )._seedOutboxProtection?.(() => seed.promise);
    },
  });
  expect(store.getState().tasks[task]).toBeDefined();
  await act(async () => {
    seed.resolve([]);
    expect(await seeded).toBe(true);
  });
  await flushMicrotasks();
  expect(store.getState().tasks[task]).toBeUndefined();
  expect(store.getState().scopeRecords.deferred[key]).toBeUndefined();
});
