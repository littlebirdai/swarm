import { setScopeCursor } from "../../test-helpers/scope-replay-fixtures";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { expect, test } from "bun:test";
import { api } from "@codecast/convex/convex/_generated/api";
import type { ReplicationChannel, ReplicationMessage } from "@platform/engine";
import { getFunctionName } from "convex/server";
import { act } from "react";
import { mountWeb } from "../../test-helpers/mountWeb";
import { useInboxStore } from "../../store/inboxStore";
import { initialScopeSubscriptionState } from "../../store/scope-subscriptions";
import { applyUpdatesToStore } from "../../store/sync-replication";
import { createScopeViewTransport } from "../../store/scope-view-transport";
import {
  floorScopeKeys,
  floorScopesStamped,
  useBootstrapCollection,
} from "../useBootstrapCollection";
import { resetInboxReplayLanes } from "../inbox-replay-lane";
import {
  useScopeSubscriptions,
  useScopedSyncChangeFeed,
} from "../use-scope-subscriptions";
import {
  catchUp,
  catchUpScope,
  createCatchUpRunner,
  useSyncChangeFeed,
} from "../use-sync-change-feed";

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

function TeamBootstrapProbe({ teamId }: { teamId: string }) {
  const { ready } = useBootstrapCollection(
    "tasks",
    api.taskWebList.webList,
    { workspace: "team", team_id: teamId },
    { select: (d: any) => d?.items ?? [] },
  );
  return <span data-ready={ready ? "1" : "0"} />;
}

test("useSyncChangeFeed always runs scoped without flag and revokes unauthorized project scope", async () => {
  const FeedFromEntry = () => {
    useSyncChangeFeed();
    return <span data-feed="1" />;
  };
  const { backend, clock } = await mountWeb(<FeedFromEntry />, {
    clock: true,
    setup(backend, state) {
      useInboxStore.setState({
        syncRole: "host",
        clientStateInitialized: true,
        scopeSubscriptions: initialScopeSubscriptionState(),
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
  await clock!.advance(1);
  await flushMicrotasks();
  const headCalls = backend.queryRequests.filter(
    ({ name }) => name === getFunctionName(api.syncLog.getHeads),
  );
  expect(headCalls.length).toBeGreaterThan(0);
  for (const call of headCalls) {
    expect(Array.isArray((call.args as any).scopes)).toBe(true);
  }
  const nonTeamId = cid("non-team-task");
  useInboxStore.setState({
    tasks: { [nonTeamId]: { _id: nonTeamId, home_scope: "project:p1" } },
  } as any);
  setScopeCursor(useInboxStore.getState(), "project:p1", 1);
  backend.set(api.syncLog.getRange, {
    actions: [],
    nextFrom: 1,
    hasMore: false,
    authorized: false,
  });
  const purgedTeams = new Set<string>();
  await act(async () => {
    await catchUpScope(
      backend.client as any,
      { scope_key: "project:p1", position: 2, floor: 0 },
      purgedTeams,
    );
  });
  expect(
    useInboxStore.getState().scopeRecords.cursors["project:p1"],
  ).toBeUndefined();
  expect(useInboxStore.getState().tasks[nonTeamId]).toBeUndefined();
});

test("team removal tombstones a subscribed restricted channel", async () => {
  const channel = cid("restricted-channel");
  const scope = `channel:${channel}`;
  const { backend } = await mountWeb(<ScopedChangeFeedProbe />, {
    setup(backend, state) {
      useInboxStore.setState({
        syncRole: "host",
        clientStateInitialized: true,
        scopeSubscriptions: initialScopeSubscriptionState(),
      });
      state.syncTable("currentUser", { _id: "viewer" });
      state.syncTable(
        "chatChannels",
        [
          {
            _id: channel,
            name: "Private room",
            kind: "private",
            workspace: `restricted:team1:${channel}`,
          },
        ],
        { isDelta: true },
      );
      backend.set(api.syncLog.getHeads, ({ scopes }) => ({
        a: 1 as const,
        v: 1,
        h: scopes.map((): [number, number] => [0, 0]),
      }));
      backend.set(api.syncLog.getRange, {
        actions: [
          {
            position: 2,
            entity_type: "scope",
            entity_id: "team1",
            op: "scope_removed",
          },
        ],
        nextFrom: 2,
        hasMore: false,
      });
    },
  });
  await act(async () => {
    await catchUpScope(
      backend.client,
      { scope_key: scope, position: 0, floor: 0 },
      new Set(),
    );
  });
  expect(useInboxStore.getState().scopeMachine[scope]?.teamId).toBe("team1");
  setScopeCursor(useInboxStore.getState(), "user:viewer", 1);
  await act(async () => {
    await catchUpScope(
      backend.client,
      { scope_key: "user:viewer", position: 2, floor: 0 },
      new Set(),
    );
  });
  expect(useInboxStore.getState().scopeMachine[scope]).toMatchObject({
    state: "revoked",
    tombstoned: true,
    teamId: "team1",
  });
});

test("follower window opens no head subscriptions", async () => {
  const { backend, container } = await mountWeb(<ScopeHookProbe />, {
    setup(backend, state) {
      useInboxStore.setState({
        syncRole: "follower",
        clientStateInitialized: true,
        scopeSubscriptions: initialScopeSubscriptionState(),
      });
      state.syncTable("currentUser", { _id: "viewer" });
      state.syncTable("teams", [{ _id: "team1" }]);
      backend.set(api.syncLog.getHeads, { h: [], v: 1, a: 1 });
    },
  });
  expect(container.textContent).toBe("");
  expect(backend.queryRequests).toEqual([]);
});

test("team bootstrap floor opens when dir:<teamId> is stamped", async () => {
  const tBoot = cid("tboot1");
  const { backend, clock, container } = await mountWeb(
    <TeamBootstrapProbe teamId="team1" />,
    {
      clock: true,
      setup(backend, state) {
        useInboxStore.setState({
          syncRole: "host",
          clientStateInitialized: true,
          scopeSubscriptions: initialScopeSubscriptionState(),
          syncLogScopeStamps: {},
        } as any);
        state.syncTable("currentUser", { _id: "viewer" });
        state.syncTable("teams", [{ _id: "team1" }]);
        setScopeCursor(state, "user:viewer", 1);
        setScopeCursor(state, "dir:team1", 1);
        backend.set(api.syncLog.getHeads, ({ scopes }) => ({
          a: 1 as const,
          v: 1,
          h: scopes.map((): [number, number] => [1, 0]),
        }));
        backend.set(api.taskWebList.webList, {
          items: [{ _id: tBoot, title: "Boot task", workspace: "team:team1" }],
          hasMore: false,
          cursor: 0,
          isDelta: false,
        });
      },
    },
  );

  expect(
    floorScopesStamped(
      useInboxStore.getState(),
      floorScopeKeys({ workspace: "team", team_id: "team1" }, "viewer"),
    ),
  ).toBe(false);

  await act(async () => {
    useInboxStore.getState().reconcileScopeSubscriptions(1000);
    await catchUp(backend.client as any);
  });
  await clock!.advance(10);

  expect(
    floorScopesStamped(
      useInboxStore.getState(),
      floorScopeKeys({ workspace: "team", team_id: "team1" }, "viewer"),
    ),
  ).toBe(true);
  expect(container.querySelector("[data-ready='1']")).toBeTruthy();
  expect(useInboxStore.getState().tasks[tBoot]?.title).toBe("Boot task");
});

test("chunks head subscriptions by 16, wakes dirty chunk, and sweeps chunk with all scopes refused", async () => {
  const projects: Record<string, any> = {};
  const pins = Array.from({ length: 18 }, (_, i) => {
    const id = `p${String(i).padStart(2, "0")}`;
    projects[id] = { _id: id, workspace: "team:team1" };
    return { kind: "project", id, label: `Project ${i}` };
  });
  const t15 = cid("tp15");
  let positions: Record<string, number> = {
    "user:viewer": 1,
    "dir:team1": 1,
  };
  for (const pin of pins) positions[`project:${pin.id}`] = 1;

  const { backend, clock } = await mountWeb(<ScopedChangeFeedProbe />, {
    clock: true,
    setup(backend, state) {
      useInboxStore.setState({
        syncRole: "host",
        clientStateInitialized: true,
        scopeSubscriptions: initialScopeSubscriptionState(),
        projects,
        clientState: { ui: { sidebar_pins: pins } } as any,
      });
      state.syncTable("currentUser", { _id: "viewer" });
      state.syncTable("teams", [{ _id: "team1" }]);
      for (const scope of Object.keys(positions)) {
        setScopeCursor(state, scope, 1);
      }
      backend.set(api.syncLog.getHeads, ({ scopes }) => ({
        a: 1 as const,
        v: 1,
        h: scopes.map((scope_key): [number, number] => [
          positions[scope_key] ?? 0,
          0,
        ]),
      }));
      backend.set(
        api.syncLog.getRange,
        ({ scope_key }: { scope_key: string }) => ({
          actions:
            scope_key === "project:p15"
              ? [
                  {
                    position: 2,
                    entity_type: "tasks",
                    entity_id: t15,
                    op: "upsert" as const,
                    patch: { title: "Updated in chunk 1" },
                  },
                ]
              : [],
          nextFrom: positions[scope_key] ?? 1,
          hasMore: false,
        }),
      );
      backend.set(api.taskWebList.webGetByIds, {
        status: "ok",
        items: [
          {
            _id: t15 as Id<"tasks">,
            _creationTime: 1,
            created_at: 1,
            updated_at: 1,
            user_id: "viewer" as Id<"users">,
            status: "open",
            source: "human",
            task_type: "task",
            priority: "medium",
            short_id: "ct-15",
            title: "Updated in chunk 1",
            workspace: "team:team1",
            home_scope: "project:p15",
          },
        ],
      });
    },
  });

  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  await clock!.advance(1);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  const chunked = backend.queryRequests
    .filter(({ name }) => name === getFunctionName(api.syncLog.getHeads))
    .filter(({ args }) => Array.isArray((args as any).scopes));
  expect(chunked.some(({ args }) => (args as any).scopes.length === 16)).toBe(
    true,
  );
  expect(chunked.some(({ args }) => (args as any).scopes.length === 4)).toBe(
    true,
  );

  const reqBefore = backend.queryRequests.length;
  await act(async () => {
    positions = { ...positions, "project:p15": 2 };
    backend.set(api.syncLog.getHeads, ({ scopes }) => ({
      a: 1 as const,
      v: 1,
      h: scopes.map((scope_key): [number, number] => [
        positions[scope_key] ?? 0,
        0,
      ]),
    }));
  });
  await clock!.advance(1600);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });

  const wakeRangeScopes = backend.queryRequests
    .slice(reqBefore)
    .filter(({ name }) => name === getFunctionName(api.syncLog.getRange))
    .map(({ args }) => (args as any).scope_key);
  expect(wakeRangeScopes).toEqual(["project:p15"]);
  expect(useInboxStore.getState().tasks[t15]?.title).toBe("Updated in chunk 1");

  const chunk1 = [...useInboxStore.getState().scopeSubscriptions.chunks[1]];
  expect(chunk1.length).toBeGreaterThan(0);
  await act(async () => {
    backend.set(api.syncLog.getHeads, ({ scopes }) => ({
      a: 1 as const,
      v: 1,
      h: scopes.map((scope): [number, number] | null =>
        chunk1.includes(scope) ? null : [1, 0],
      ),
    }));
  });
  await act(async () => {
    await catchUp(backend.client as any, undefined, { scopes: chunk1 });
  });
  await flushMicrotasks();
  for (const denied of chunk1) {
    expect(
      useInboxStore.getState().scopeSubscriptions.active[denied],
    ).toBeUndefined();
    expect(
      useInboxStore.getState().scopeSubscriptions.chunks.flat(),
    ).not.toContain(denied);
  }
});

test("grace expires on a visible window after 60 s and handles follower views", async () => {
  const tView = cid("tview");
  const tUser = cid("tuser");
  const { backend, clock, store } = await mountWeb(<ScopeHookProbe />, {
    clock: true,
    setup(backend, state) {
      useInboxStore.setState({
        syncRole: "host",
        clientStateInitialized: true,
        scopeSubscriptions: initialScopeSubscriptionState(),
        teams: [{ _id: "team1" }] as any,
        projects: {
          "p-view": {
            _id: "p-view",
            title: "Project View",
            status: "active",
            created_at: 1,
            updated_at: 1,
            workspace: "team:team1",
          },
          "p-peer": {
            _id: "p-peer",
            title: "Project Peer",
            status: "active",
            created_at: 1,
            updated_at: 1,
            workspace: "team:team1",
          },
        },
        activeTabId: "tab1",
        tabs: [
          { id: "tab1", path: "/projects/p-view", title: "Project" },
        ] as any,
        tasks: {
          [tView]: { _id: tView, home_scope: "project:p-view" },
          [tUser]: { _id: tUser, home_scope: "user:viewer" },
        } as any,
      });
      state.syncTable("currentUser", { _id: "viewer" });
      backend.set(api.syncLog.getHeads, ({ scopes }) => ({
        a: 1 as const,
        v: 1,
        h: scopes.map((): [number, number] => [1, 0]),
      }));
    },
  });

  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  await clock!.advance(1);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(
    store.getState().scopeSubscriptions.active["project:p-view"],
  ).toBeDefined();

  await act(async () => {
    useInboxStore.setState({
      tabs: [{ id: "tab1", path: "/inbox", title: "Inbox" }] as any,
    });
  });

  await clock!.advance(59_000);
  expect(
    store.getState().scopeSubscriptions.active["project:p-view"],
  ).toBeDefined();
  expect(store.getState().tasks[tView]).toBeDefined();

  await clock!.advance(1500);
  expect(
    store.getState().scopeSubscriptions.active["project:p-view"],
  ).toBeUndefined();
  expect(store.getState().tasks[tView]).toBeDefined();
  expect(store.getState().pending[`tasks:${tView}`]).toBeUndefined();
  expect(store.getState().tasks[tUser]).toBeDefined();

  const lastHeadArgs = backend.queryRequests
    .filter(({ name }) => name === getFunctionName(api.syncLog.getHeads))
    .at(-1)?.args as { scopes?: string[] } | undefined;
  expect(lastHeadArgs?.scopes).toEqual(["user:viewer", "dir:team1"]);

  const hostMsgs: ReplicationMessage[] = [];
  let listener: ((m: ReplicationMessage) => void) | null = null;
  const rxChannel: ReplicationChannel = {
    post(m) {
      hostMsgs.push(m);
      listener?.(m);
    },
    onMessage(cb) {
      listener = cb;
      return () => {
        listener = null;
      };
    },
  };
  const hostTransport = createScopeViewTransport({
    selfId: "host",
    channel: rxChannel,
    getState: store.getState,
    subscribe: store.subscribe,
    onPeerView: (peer, scopes) =>
      store.getState().setPeerViewScopes(peer, scopes),
    onClearPeerViews: () => store.getState().clearPeerViewScopes(),
  });
  hostTransport.startHost();
  const followerTransport = createScopeViewTransport({
    selfId: "follower-1",
    channel: rxChannel,
    getState: () =>
      ({
        ...store.getState(),
        activeTabId: "f-tab",
        tabs: [{ id: "f-tab", path: "/projects/p-peer" }],
      }) as any,
    subscribe: () => () => {},
    onPeerView() {},
    onClearPeerViews() {},
  });
  const unsub = hostTransport.channel.onMessage(() => {});
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    followerTransport.startFollowing();
    await Promise.resolve();
  });
  expect(store.getState().scopeSubscriptions.peerViews["follower-1"]).toEqual([
    "project:p-peer",
  ]);
  await act(async () => {
    followerTransport.stop();
    await Promise.resolve();
  });
  expect(
    store.getState().scopeSubscriptions.peerViews["follower-1"],
  ).toBeUndefined();
  unsub();
  hostTransport.stop();
  expect(hostMsgs.length).toBeGreaterThan(0);

  const tFollowerOpen = cid("tfolloweropen");
  await act(async () => {
    useInboxStore.setState({
      syncRole: "follower",
      activeTabId: "f-tab",
      tabs: [{ id: "f-tab", path: "/projects/p-peer" }] as any,
      tasks: {
        [tFollowerOpen]: { _id: tFollowerOpen, home_scope: "project:p-peer" },
      } as any,
    });
    applyUpdatesToStore([{ key: "tasks", removes: [tFollowerOpen] }]);
    await Promise.resolve();
  });
  expect(useInboxStore.getState().tasks[tFollowerOpen]).toBeUndefined();
});

function inlineTask(id: string, title: string) {
  return {
    _id: id as Id<"tasks">,
    _creationTime: 1,
    created_at: 1,
    updated_at: 1,
    user_id: "viewer" as Id<"users">,
    status: "open",
    source: "human",
    task_type: "task",
    priority: "medium",
    short_id: "ct-77",
    title,
    workspace: "user:viewer",
  };
}

async function mountInlineScope(
  task: string,
  heads: (args: { scopes: string[]; from?: (number | null)[] }) => any,
  range: (args: { scope_key: string; from: number }) => any,
) {
  const mounted = await mountWeb(<span />, {
    setup(backend, state) {
      useInboxStore.setState({
        syncRole: "host",
        clientStateInitialized: true,
        scopeSubscriptions: initialScopeSubscriptionState(),
      });
      state.syncTable("currentUser", { _id: "viewer" });
      state.syncTable(
        "tasks",
        [inlineTask(task, "Before")] as any,
        {
          isDelta: true,
        } as any,
      );
      setScopeCursor(state, "user:viewer", 1);
      backend.set(api.syncLog.getHeads, heads as any);
      backend.set(api.syncLog.getRange, range as any);
    },
  });
  await act(async () => {
    await catchUp(mounted.backend.client as any, undefined, {
      scopes: ["user:viewer"],
    });
  });
  await flushMicrotasks();
  const calls = (fn: any) =>
    mounted.backend.queryRequests.filter(
      ({ name }) => name === getFunctionName(fn),
    );
  return {
    headCalls: calls(api.syncLog.getHeads),
    rangeCalls: calls(api.syncLog.getRange),
  };
}

const titleUpsert = (id: string, position: number, title: string) => ({
  position,
  entity_type: "tasks",
  entity_id: id,
  op: "upsert" as const,
  patch: { title },
});

test("a small edit carried inline by getHeads settles with zero getRange calls", async () => {
  const task = cid("inline-one");
  const { headCalls, rangeCalls } = await mountInlineScope(
    task,
    ({ scopes, from }) => ({
      a: 1 as const,
      v: 1,
      h: scopes.map((): [number, number] => [2, 0]),
      e: scopes.map((_, i) =>
        from?.[i] === 1
          ? { from: 1, nextFrom: 2, actions: [titleUpsert(task, 2, "Inline")] }
          : null,
      ),
    }),
    () => {
      throw new Error("getRange must not be called");
    },
  );
  expect(headCalls.map(({ args }) => (args as any).from)).toEqual([[1]]);
  expect(rangeCalls).toHaveLength(0);
  expect(useInboxStore.getState().tasks[task]?.title).toBe("Inline");
  expect(
    useInboxStore.getState().scopeRecords.cursors["user:viewer"]?.position,
  ).toBe(2);
});

test("a gap getHeads does not carry falls back to getRange and drops no entry", async () => {
  const task = cid("inline-gap");
  const { rangeCalls } = await mountInlineScope(
    task,
    ({ scopes }) => ({
      a: 1 as const,
      v: 1,
      h: scopes.map((): [number, number] => [3, 0]),
      e: scopes.map(() => null),
    }),
    ({ from }) => ({
      actions:
        from === 1
          ? [titleUpsert(task, 2, "First"), titleUpsert(task, 3, "Second")]
          : [],
      nextFrom: 3,
      hasMore: false,
    }),
  );
  expect(rangeCalls.map(({ args }) => (args as any).from)).toEqual([1]);
  expect(useInboxStore.getState().tasks[task]?.title).toBe("Second");
  expect(
    useInboxStore.getState().scopeRecords.cursors["user:viewer"]?.position,
  ).toBe(3);
});

test("an inline range that starts at another cursor is ignored for getRange", async () => {
  const task = cid("inline-stale");
  const { rangeCalls } = await mountInlineScope(
    task,
    ({ scopes }) => ({
      a: 1 as const,
      v: 1,
      h: scopes.map((): [number, number] => [2, 0]),
      e: scopes.map(() => ({
        from: 0,
        nextFrom: 2,
        actions: [titleUpsert(task, 2, "Stale")],
      })),
    }),
    () => ({
      actions: [titleUpsert(task, 2, "Ranged")],
      nextFrom: 2,
      hasMore: false,
    }),
  );
  expect(rangeCalls).toHaveLength(1);
  expect(useInboxStore.getState().tasks[task]?.title).toBe("Ranged");
});
